import { Injectable } from '@nestjs/common';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { redis } from '../../database/redis';
import { withTenantTx } from '../../database/with-tenant-tx';
import { categories } from '../../database/schema/tenant/categories';
import { products } from '../../database/schema/tenant/products';
import { productModifiers } from '../../database/schema/tenant/product-modifiers';
import { modifierOptions } from '../../database/schema/tenant/modifier-options';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { kopecksToRubbles } from '../../common/money/money';
import type {
  CategoryCreateDto,
  CategoryPatchDto,
  ModifierCreateDto,
  ModifierOptionCreateDto,
  ProductCreateDto,
  ProductPatchDto,
} from './dto/menu.dto';

const MENU_CACHE_TTL_SECONDS = 60;
const menuCacheKey = (tenantId: string): string => `menu:${tenantId}`;

export interface PublicMenuProduct {
  id: string;
  name: string;
  slug: string;
  description: string | null;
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
  sortOrder: number;
  products: PublicMenuProduct[];
}

@Injectable()
export class MenuService {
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
      const [row] = await tx.insert(categories).values({ ...dto, tenantId }).returning();
      await this.invalidateMenu(tenantId);
      return row!;
    });
  }

  async updateCategory(tenantId: string, id: string, dto: CategoryPatchDto) {
    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .update(categories)
        .set({ ...dto, updatedAt: new Date() })
        .where(and(eq(categories.id, id), eq(categories.tenantId, tenantId), isNull(categories.deletedAt)))
        .returning();
      if (!rows[0]) throw new AppError(ErrorCode.NOT_FOUND, 'Категория не найдена');
      await this.invalidateMenu(tenantId);
      return rows[0];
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

  async createProduct(tenantId: string, dto: ProductCreateDto) {
    return withTenantTx(tenantId, async (tx) => {
      const [category] = await tx
        .select({ id: categories.id })
        .from(categories)
        .where(and(eq(categories.id, dto.categoryId), eq(categories.tenantId, tenantId)))
        .limit(1);
      if (!category) throw new AppError(ErrorCode.VALIDATION_ERROR, 'Категория не найдена');

      const [row] = await tx.insert(products).values({ ...dto, tenantId }).returning();
      await this.invalidateMenu(tenantId);
      return row!;
    });
  }

  async updateProduct(tenantId: string, id: string, dto: ProductPatchDto) {
    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .update(products)
        .set({ ...dto, updatedAt: new Date() })
        .where(and(eq(products.id, id), eq(products.tenantId, tenantId), isNull(products.deletedAt)))
        .returning();
      if (!rows[0]) throw new AppError(ErrorCode.NOT_FOUND, 'Продукт не найден');
      await this.invalidateMenu(tenantId);
      return rows[0];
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
      await this.invalidateMenu(tenantId);
      return row!;
    });
  }

  async createModifierOption(tenantId: string, modifierId: string, dto: ModifierOptionCreateDto) {
    return withTenantTx(tenantId, async (tx) => {
      const [modifier] = await tx
        .select({ id: productModifiers.id })
        .from(productModifiers)
        .where(and(eq(productModifiers.id, modifierId), eq(productModifiers.tenantId, tenantId)))
        .limit(1);
      if (!modifier) throw new AppError(ErrorCode.NOT_FOUND, 'Модификатор не найден');

      const [row] = await tx.insert(modifierOptions).values({ ...dto, tenantId, modifierId }).returning();
      await this.invalidateMenu(tenantId);
      return row!;
    });
  }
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