import { Injectable } from '@nestjs/common';
import { and, asc, count, eq, inArray, isNull, ne } from 'drizzle-orm';
import { redis } from '../../database/redis';
import { withTenantTx, type TenantTx } from '../../database/with-tenant-tx';
import { categories } from '../../database/schema/tenant/categories';
import { products } from '../../database/schema/tenant/products';
import { productModifiers } from '../../database/schema/tenant/product-modifiers';
import { modifierOptions } from '../../database/schema/tenant/modifier-options';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { kopecksToRubbles } from '../../common/money/money';
import { writeOutboxEvent } from '../outbox/outbox.service';
import { FilesService } from '../files/files.service';
import type {
  CategoryCreateDto,
  CategoryPatchDto,
  ModifierCreateDto,
  ModifierOptionCreateDto,
  ModifierOptionPatchDto,
  ModifierPatchDto,
  ProductCreateDto,
  ProductPatchDto,
} from './dto/menu.dto';

const MENU_CACHE_TTL_SECONDS = 60;
const menuCacheKey = (tenantId: string): string => `menu:${tenantId}`;

/**
 * PG unique_violation (UNIQUE(tenant_id, slug)) → 409 CONFLICT, не 500.
 * Drizzle может оборачивать pg-ошибку — проверяем code и цепочку cause
 * (тот же паттерн, что в idempotency.interceptor).
 */
function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === '23505') return true;
  const cause = error instanceof Error ? error.cause : undefined;
  const causeCode = cause instanceof Error ? (cause as { code?: unknown }).code : undefined;
  return causeCode === '23505';
}

function slugConflict(kind: 'Товар' | 'Категория', slug: string): AppError {
  return new AppError(ErrorCode.CONFLICT, `${kind} с таким slug уже существует`, { slug });
}

/** Старая цена (если задана) строго больше текущей — иначе 422. */
function assertOldPrice(priceKopecks: number, oldPriceKopecks: number | null | undefined): void {
  if (oldPriceKopecks !== null && oldPriceKopecks !== undefined && oldPriceKopecks <= priceKopecks) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'Старая цена должна быть больше текущей');
  }
}

/**
 * P2: outbox-событие menu.updated — в той же транзакции, что и мутация.
 * Диспетчер шлёт его только в /staff-комнату tenant:{id} (aggregateType
 * 'menu' → orderId null → на /client не попадает; изоляция не нарушается).
 */
async function emitMenuUpdated(
  tx: TenantTx,
  tenantId: string,
  entity: 'category' | 'product' | 'modifier' | 'modifier_option',
  id: string,
  action: 'created' | 'updated' | 'deleted',
): Promise<void> {
  await writeOutboxEvent(tx, {
    eventType: 'menu.updated',
    aggregateType: 'menu',
    aggregateId: tenantId,
    payload: { entity, id, action },
    tenantId,
  });
}

export interface PublicMenuProduct {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  icon: string | null;
  price: string;
  oldPrice: string | null;
  imageUrl: string | null;
  preparationTimeMin: number;
  weightGrams: number | null;
  calories: number | null;
  tags: string[];
  modifiers: PublicModifier[];
}

export interface PublicModifier {
  id: string;
  name: string;
  isRequired: boolean;
  maxSelect: number;
  options: { id: string; name: string; priceDelta: string; isDefault: boolean }[];
}

export interface PublicMenuCategory {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  icon: string | null;
  sortOrder: number;
  products: PublicMenuProduct[];
}

@Injectable()
export class MenuService {
  constructor(private readonly files: FilesService) {}

  /** Публичное меню (только доступные позиции), кэш Redis 60с. */
  async getMenu(tenantId: string): Promise<PublicMenuCategory[]> {
    const cached = await redis.get(menuCacheKey(tenantId));
    if (cached) return JSON.parse(cached) as PublicMenuCategory[];

    const menu = await withTenantTx(tenantId, async (tx) => {
      const cats = await tx
        .select()
        .from(categories)
        .where(and(eq(categories.tenantId, tenantId), eq(categories.isActive, true), isNull(categories.deletedAt)))
        .orderBy(asc(categories.sortOrder));

      const prods = await tx
        .select()
        .from(products)
        .where(and(eq(products.tenantId, tenantId), eq(products.isAvailable, true), isNull(products.deletedAt)))
        .orderBy(asc(products.sortOrder));

      const mods = await tx
        .select()
        .from(productModifiers)
        .where(eq(productModifiers.tenantId, tenantId))
        .orderBy(asc(productModifiers.sortOrder));

      const opts = await tx
        .select()
        .from(modifierOptions)
        .where(eq(modifierOptions.tenantId, tenantId))
        .orderBy(asc(modifierOptions.sortOrder));

      return cats.map((cat) => ({
        id: cat.id,
        name: cat.name,
        slug: cat.slug,
        description: cat.description,
        icon: cat.icon,
        sortOrder: cat.sortOrder,
        products: prods
          .filter((p) => p.categoryId === cat.id)
          .map((p) => toPublicProduct(p, mods, opts)),
      }));
    });

    await redis.set(menuCacheKey(tenantId), JSON.stringify(menu), 'EX', MENU_CACHE_TTL_SECONDS);
    return menu;
  }

  async invalidateMenu(tenantId: string): Promise<void> {
    await redis.del(menuCacheKey(tenantId));
  }

  // ─── Админ-CRUD ────────────────────────────────────────────────────────────

  async listCategories(tenantId: string) {
    return withTenantTx(tenantId, async (tx) =>
      tx
        .select()
        .from(categories)
        .where(and(eq(categories.tenantId, tenantId), isNull(categories.deletedAt)))
        .orderBy(asc(categories.sortOrder)),
    );
  }

  async createCategory(tenantId: string, dto: CategoryCreateDto) {
    return withTenantTx(tenantId, async (tx) => {
      let row: (typeof categories.$inferSelect) | undefined;
      try {
        [row] = await tx.insert(categories).values({ ...dto, tenantId }).returning();
      } catch (error) {
        // Гонка двух вставок одного slug: UNIQUE(tenant_id, slug) → 409.
        if (isUniqueViolation(error)) throw slugConflict('Категория', dto.slug);
        throw error;
      }
      await emitMenuUpdated(tx, tenantId, 'category', row!.id, 'created');
      await this.invalidateMenu(tenantId);
      return row!;
    });
  }

  async updateCategory(tenantId: string, id: string, dto: CategoryPatchDto) {
    return withTenantTx(tenantId, async (tx) => {
      let rows: (typeof categories.$inferSelect)[];
      try {
        rows = await tx
          .update(categories)
          .set({ ...dto, updatedAt: new Date() })
          .where(and(eq(categories.id, id), eq(categories.tenantId, tenantId), isNull(categories.deletedAt)))
          .returning();
      } catch (error) {
        if (isUniqueViolation(error)) throw slugConflict('Категория', dto.slug ?? '');
        throw error;
      }
      if (!rows[0]) throw new AppError(ErrorCode.NOT_FOUND, 'Категория не найдена');
      await emitMenuUpdated(tx, tenantId, 'category', rows[0].id, 'updated');
      await this.invalidateMenu(tenantId);
      return rows[0];
    });
  }

  /** Soft-delete категории; если есть живые товары — 409 с productsCount. */
  async deleteCategory(tenantId: string, id: string) {
    return withTenantTx(tenantId, async (tx) => {
      const [category] = await tx
        .select({ id: categories.id })
        .from(categories)
        .where(and(eq(categories.id, id), eq(categories.tenantId, tenantId), isNull(categories.deletedAt)))
        .limit(1);
      if (!category) throw new AppError(ErrorCode.NOT_FOUND, 'Категория не найдена');

      const [{ value: productsCount }] = await tx
        .select({ value: count() })
        .from(products)
        .where(and(eq(products.tenantId, tenantId), eq(products.categoryId, id), isNull(products.deletedAt)));

      if (productsCount > 0) {
        throw new AppError(ErrorCode.CONFLICT, 'В категории есть товары — сначала удалите или перенесите их', {
          productsCount,
        });
      }

      await tx
        .update(categories)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(categories.id, id), eq(categories.tenantId, tenantId)));
      await emitMenuUpdated(tx, tenantId, 'category', id, 'deleted');
      await this.invalidateMenu(tenantId);
      return { id, deleted: true };
    });
  }

  async listProducts(tenantId: string) {
    return withTenantTx(tenantId, async (tx) =>
      tx
        .select()
        .from(products)
        .where(and(eq(products.tenantId, tenantId), isNull(products.deletedAt)))
        .orderBy(asc(products.sortOrder)),
    );
  }

  /**
   * Картинка товара: imageId — ссылка на живой файл реестра (резолв URL в той
   * же транзакции; нет/чужой/удалён → 422 VALIDATION_ERROR `{imageId}`),
   * null — очистить, undefined — оставить переданный imageUrl (legacy-путь).
   */
  private async resolveImageUrl(
    tx: TenantTx,
    tenantId: string,
    imageId: string | null | undefined,
    directUrl: string | undefined,
  ): Promise<string | null | undefined> {
    if (imageId === undefined) return directUrl;
    if (imageId === null) return null;
    return this.files.resolveUrlInTx(tx, tenantId, imageId);
  }

  async createProduct(tenantId: string, dto: ProductCreateDto) {
    return withTenantTx(tenantId, async (tx) => {
      // Категория должна существовать и быть НЕ удалённой.
      const [category] = await tx
        .select({ id: categories.id })
        .from(categories)
        .where(and(eq(categories.id, dto.categoryId), eq(categories.tenantId, tenantId), isNull(categories.deletedAt)))
        .limit(1);
      if (!category) throw new AppError(ErrorCode.VALIDATION_ERROR, 'Категория не найдена');

      assertOldPrice(dto.priceKopecks, dto.oldPriceKopecks);

      // imageId (ссылка на реестр файлов) приоритетнее imageUrl; null — очистить.
      const { imageId, ...rest } = dto;
      const imageUrl = await this.resolveImageUrl(tx, tenantId, imageId, rest.imageUrl);

      let row: (typeof products.$inferSelect) | undefined;
      try {
        [row] = await tx.insert(products).values({ ...rest, imageUrl, tenantId }).returning();
      } catch (error) {
        if (isUniqueViolation(error)) throw slugConflict('Товар', dto.slug);
        throw error;
      }
      await emitMenuUpdated(tx, tenantId, 'product', row!.id, 'created');
      await this.invalidateMenu(tenantId);
      return row!;
    });
  }

  /**
   * Сырая строка товара + modifiers[] с options[] (копейки числом).
   * Чужой/удалённый товар → 404.
   */
  async getProduct(tenantId: string, id: string) {
    return withTenantTx(tenantId, async (tx) => {
      const [product] = await tx
        .select()
        .from(products)
        .where(and(eq(products.id, id), eq(products.tenantId, tenantId), isNull(products.deletedAt)))
        .limit(1);
      if (!product) throw new AppError(ErrorCode.NOT_FOUND, 'Продукт не найден');

      const mods = await tx
        .select()
        .from(productModifiers)
        .where(eq(productModifiers.productId, id))
        .orderBy(asc(productModifiers.sortOrder));

      const opts = mods.length
        ? await tx
            .select()
            .from(modifierOptions)
            .where(inArray(modifierOptions.modifierId, mods.map((m) => m.id)))
            .orderBy(asc(modifierOptions.sortOrder))
        : [];

      return {
        ...product,
        modifiers: mods.map((m) => ({
          ...m,
          options: opts.filter((o) => o.modifierId === m.id),
        })),
      };
    });
  }

  async updateProduct(tenantId: string, id: string, dto: ProductPatchDto) {
    return withTenantTx(tenantId, async (tx) => {
      const [existing] = await tx
        .select()
        .from(products)
        .where(and(eq(products.id, id), eq(products.tenantId, tenantId), isNull(products.deletedAt)))
        .limit(1);
      if (!existing) throw new AppError(ErrorCode.NOT_FOUND, 'Продукт не найден');

      // Смена категории: новая тоже должна быть живая.
      if (dto.categoryId !== undefined && dto.categoryId !== existing.categoryId) {
        const [category] = await tx
          .select({ id: categories.id })
          .from(categories)
          .where(and(eq(categories.id, dto.categoryId), eq(categories.tenantId, tenantId), isNull(categories.deletedAt)))
          .limit(1);
        if (!category) throw new AppError(ErrorCode.VALIDATION_ERROR, 'Категория не найдена');
      }

      // oldPrice валидируется по ЭФФЕКТИВНЫМ значениям (patch partial).
      const effectivePrice = dto.priceKopecks ?? existing.priceKopecks;
      const effectiveOld = dto.oldPriceKopecks !== undefined ? dto.oldPriceKopecks : existing.oldPriceKopecks;
      assertOldPrice(effectivePrice, effectiveOld);

      // imageId (ссылка на реестр файлов) приоритетнее imageUrl; patch-семантика:
      // undefined — не менять, null — очистить (резолв в той же транзакции).
      const { imageId, ...rest } = dto;
      const imageUrl = await this.resolveImageUrl(tx, tenantId, imageId, rest.imageUrl);

      let rows: (typeof products.$inferSelect)[];
      try {
        rows = await tx
          .update(products)
          .set({ ...rest, imageUrl, updatedAt: new Date() })
          .where(and(eq(products.id, id), eq(products.tenantId, tenantId), isNull(products.deletedAt)))
          .returning();
      } catch (error) {
        if (isUniqueViolation(error)) throw slugConflict('Товар', dto.slug ?? existing.slug);
        throw error;
      }
      if (!rows[0]) throw new AppError(ErrorCode.NOT_FOUND, 'Продукт не найден');
      await emitMenuUpdated(tx, tenantId, 'product', rows[0].id, 'updated');
      await this.invalidateMenu(tenantId);
      return rows[0];
    });
  }

  /** Soft-delete товара: deletedAt = now(); история заказов не трогается. */
  async deleteProduct(tenantId: string, id: string) {
    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .update(products)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(products.id, id), eq(products.tenantId, tenantId), isNull(products.deletedAt)))
        .returning();
      if (!rows[0]) throw new AppError(ErrorCode.NOT_FOUND, 'Продукт не найден');
      await emitMenuUpdated(tx, tenantId, 'product', id, 'deleted');
      await this.invalidateMenu(tenantId);
      return { id, deleted: true };
    });
  }

  async setAvailability(tenantId: string, id: string, isAvailable: boolean) {
    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .update(products)
        .set({ isAvailable, updatedAt: new Date() })
        .where(and(eq(products.id, id), eq(products.tenantId, tenantId), isNull(products.deletedAt)))
        .returning();
      if (!rows[0]) throw new AppError(ErrorCode.NOT_FOUND, 'Продукт не найден');
      await emitMenuUpdated(tx, tenantId, 'product', id, 'updated');
      await this.invalidateMenu(tenantId);
      return rows[0];
    });
  }

  async createModifier(tenantId: string, productId: string, dto: ModifierCreateDto) {
    return withTenantTx(tenantId, async (tx) => {
      const [product] = await tx
        .select({ id: products.id })
        .from(products)
        .where(and(eq(products.id, productId), eq(products.tenantId, tenantId), isNull(products.deletedAt)))
        .limit(1);
      if (!product) throw new AppError(ErrorCode.NOT_FOUND, 'Продукт не найден');

      const [row] = await tx.insert(productModifiers).values({ ...dto, tenantId, productId }).returning();
      await emitMenuUpdated(tx, tenantId, 'modifier', row!.id, 'created');
      await this.invalidateMenu(tenantId);
      // Единый контракт: агрегат модификатора (у нового групп опций ещё нет).
      return { ...row!, options: [] };
    });
  }

  /**
   * Partial-обновление модификатора (имя/обязательность/maxSelect/сортировка).
   * Инвариант: дефолтных опций не может быть больше нового maxSelect → 422
   * (иначе инвариант обходился бы через PATCH, в отличие от create/update опции).
   */
  async updateModifier(tenantId: string, id: string, dto: ModifierPatchDto) {
    return withTenantTx(tenantId, async (tx) => {
      if (dto.maxSelect !== undefined) {
        const [{ value: defaultsCount }] = await tx
          .select({ value: count() })
          .from(modifierOptions)
          .where(and(eq(modifierOptions.modifierId, id), eq(modifierOptions.isDefault, true)));
        if (defaultsCount > dto.maxSelect) {
          throw new AppError(
            ErrorCode.VALIDATION_ERROR,
            `Дефолтных опций ${defaultsCount} — не может быть больше maxSelect (${dto.maxSelect})`,
            { modifierId: id, maxSelect: dto.maxSelect, defaults: defaultsCount },
          );
        }
      }

      const rows = await tx
        .update(productModifiers)
        .set({ ...dto, updatedAt: new Date() })
        .where(and(eq(productModifiers.id, id), eq(productModifiers.tenantId, tenantId)))
        .returning();
      if (!rows[0]) throw new AppError(ErrorCode.NOT_FOUND, 'Модификатор не найден');
      await emitMenuUpdated(tx, tenantId, 'modifier', id, 'updated');
      await this.invalidateMenu(tenantId);
      return await this.modifierAggregate(tx, tenantId, id);
    });
  }

  /** Hard-delete модификатора: опции удаляются CASCADE; снапшоты order_items живут. */
  async deleteModifier(tenantId: string, id: string) {
    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .delete(productModifiers)
        .where(and(eq(productModifiers.id, id), eq(productModifiers.tenantId, tenantId)))
        .returning();
      if (!rows[0]) throw new AppError(ErrorCode.NOT_FOUND, 'Модификатор не найден');
      await emitMenuUpdated(tx, tenantId, 'modifier', id, 'deleted');
      await this.invalidateMenu(tenantId);
      return { id, deleted: true };
    });
  }

  async createModifierOption(tenantId: string, modifierId: string, dto: ModifierOptionCreateDto) {
    return withTenantTx(tenantId, async (tx) => {
      const [modifier] = await tx
        .select({ id: productModifiers.id, maxSelect: productModifiers.maxSelect })
        .from(productModifiers)
        .where(and(eq(productModifiers.id, modifierId), eq(productModifiers.tenantId, tenantId)))
        .limit(1);
      if (!modifier) throw new AppError(ErrorCode.NOT_FOUND, 'Модификатор не найден');

      // Дефолтных опций не может быть больше maxSelect.
      if (dto.isDefault) {
        const [{ value: defaultsCount }] = await tx
          .select({ value: count() })
          .from(modifierOptions)
          .where(and(eq(modifierOptions.modifierId, modifierId), eq(modifierOptions.isDefault, true)));
        if (defaultsCount >= modifier.maxSelect) {
          throw new AppError(
            ErrorCode.VALIDATION_ERROR,
            `Опций по умолчанию уже ${defaultsCount} — не больше maxSelect (${modifier.maxSelect})`,
          );
        }
      }

      const [row] = await tx.insert(modifierOptions).values({ ...dto, tenantId, modifierId }).returning();
      await emitMenuUpdated(tx, tenantId, 'modifier_option', row!.id, 'created');
      await this.invalidateMenu(tenantId);
      // Единый контракт: агрегат модификатора с актуальными опциями.
      return await this.modifierAggregate(tx, tenantId, modifierId);
    });
  }

  /** Partial-обновление опции; проверка цепочки владения option → modifier → tenant. */
  async updateModifierOption(tenantId: string, modifierId: string, optionId: string, dto: ModifierOptionPatchDto) {
    return withTenantTx(tenantId, async (tx) => {
      await assertOptionOwnership(tx, tenantId, modifierId, optionId);

      // При смене isDefault — лимит дефолтов по maxSelect модификатора.
      if (dto.isDefault === true) {
        const [modifier] = await tx
          .select({ maxSelect: productModifiers.maxSelect })
          .from(productModifiers)
          .where(and(eq(productModifiers.id, modifierId), eq(productModifiers.tenantId, tenantId)))
          .limit(1);
        const [{ value: defaultsCount }] = await tx
          .select({ value: count() })
          .from(modifierOptions)
          .where(
            and(
              eq(modifierOptions.modifierId, modifierId),
              eq(modifierOptions.isDefault, true),
              ne(modifierOptions.id, optionId),
            ),
          );
        if (modifier && defaultsCount >= modifier.maxSelect) {
          throw new AppError(
            ErrorCode.VALIDATION_ERROR,
            `Опций по умолчанию уже ${defaultsCount} — не больше maxSelect (${modifier.maxSelect})`,
          );
        }
      }

      const rows = await tx
        .update(modifierOptions)
        .set(dto)
        .where(and(eq(modifierOptions.id, optionId), eq(modifierOptions.modifierId, modifierId), eq(modifierOptions.tenantId, tenantId)))
        .returning();
      if (!rows[0]) throw new AppError(ErrorCode.NOT_FOUND, 'Опция не найдена');
      await emitMenuUpdated(tx, tenantId, 'modifier_option', optionId, 'updated');
      await this.invalidateMenu(tenantId);
      // Единый контракт: агрегат модификатора с актуальными опциями.
      return await this.modifierAggregate(tx, tenantId, modifierId);
    });
  }

  async deleteModifierOption(tenantId: string, modifierId: string, optionId: string) {
    return withTenantTx(tenantId, async (tx) => {
      await assertOptionOwnership(tx, tenantId, modifierId, optionId);
      const rows = await tx
        .delete(modifierOptions)
        .where(and(eq(modifierOptions.id, optionId), eq(modifierOptions.modifierId, modifierId), eq(modifierOptions.tenantId, tenantId)))
        .returning();
      if (!rows[0]) throw new AppError(ErrorCode.NOT_FOUND, 'Опция не найдена');
      await emitMenuUpdated(tx, tenantId, 'modifier_option', optionId, 'deleted');
      await this.invalidateMenu(tenantId);
      return { id: optionId, deleted: true };
    });
  }

  /**
   * Агрегат модификатора: полная строка + опции по sortOrder (B1 — единый
   * контракт ответов всех мутаций модификаторов/опций; копейки числом).
   * Вызывается после мутаций внутри транзакции; модификатор уже проверен.
   */
  private async modifierAggregate(tx: TenantTx, tenantId: string, modifierId: string) {
    const [modifier] = await tx
      .select()
      .from(productModifiers)
      .where(and(eq(productModifiers.id, modifierId), eq(productModifiers.tenantId, tenantId)))
      .limit(1);
    if (!modifier) throw new AppError(ErrorCode.NOT_FOUND, 'Модификатор не найден');
    const options = await tx
      .select()
      .from(modifierOptions)
      .where(and(eq(modifierOptions.modifierId, modifierId), eq(modifierOptions.tenantId, tenantId)))
      .orderBy(asc(modifierOptions.sortOrder));
    return { ...modifier, options };
  }
}

/** Опция принадлежит модификатору того же тенанта — иначе 404. */
async function assertOptionOwnership(tx: TenantTx, tenantId: string, modifierId: string, optionId: string): Promise<void> {
  const [option] = await tx
    .select({ id: modifierOptions.id })
    .from(modifierOptions)
    .where(
      and(
        eq(modifierOptions.id, optionId),
        eq(modifierOptions.modifierId, modifierId),
        eq(modifierOptions.tenantId, tenantId),
      ),
    )
    .limit(1);
  if (!option) throw new AppError(ErrorCode.NOT_FOUND, 'Опция не найдена');
}

function toPublicProduct(
  product: typeof products.$inferSelect,
  mods: (typeof productModifiers.$inferSelect)[],
  opts: (typeof modifierOptions.$inferSelect)[],
): PublicMenuProduct {
  return {
    id: product.id,
    name: product.name,
    slug: product.slug,
    description: product.description,
    icon: product.icon,
    price: kopecksToRubbles(product.priceKopecks),
    oldPrice: product.oldPriceKopecks === null ? null : kopecksToRubbles(product.oldPriceKopecks),
    imageUrl: product.imageUrl,
    preparationTimeMin: product.preparationTimeMin,
    weightGrams: product.weightGrams,
    calories: product.calories,
    tags: product.tags,
    modifiers: mods
      .filter((m) => m.productId === product.id)
      .map((m) => ({
        id: m.id,
        name: m.name,
        isRequired: m.isRequired,
        maxSelect: m.maxSelect,
        options: opts
          .filter((o) => o.modifierId === m.id)
          .map((o) => ({
            id: o.id,
            name: o.name,
            priceDelta: kopecksToRubbles(o.priceDeltaKopecks),
            isDefault: o.isDefault,
          })),
      })),
  };
}