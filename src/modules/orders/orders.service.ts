import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { withTenantTx, type TenantTx } from '../../database/with-tenant-tx';
import { lockTenantQueue } from '../../database/tenant-lock';
import { hexEquals, sha256Hex } from '../../common/security/hashing';
import { tenantSettings } from '../../database/schema/tenant/tenant-settings';
import { products } from '../../database/schema/tenant/products';
import { productModifiers } from '../../database/schema/tenant/product-modifiers';
import { modifierOptions } from '../../database/schema/tenant/modifier-options';
import { orders } from '../../database/schema/tenant/orders';
import { orderItems } from '../../database/schema/tenant/order-items';
import { orderNumberSeq } from '../../database/schema/tenant/order-number-seq';
import { queueItems } from '../../database/schema/tenant/queue-items';
import { deliveryOrders } from '../../database/schema/tenant/delivery-orders';
import { restaurantTables } from '../../database/schema/tenant/tables';
import { payments } from '../../database/schema/tenant/payments';
import { customers } from '../../database/schema/tenant/customers';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { kopecksToRubbles } from '../../common/money/money';
import { distanceMeters, roundMeters, type GeoPoint } from '../../common/geo/haversine';
import { isInsideDeliveryZone } from '../../common/geo/zone';
import { writeOutboxEvent } from '../outbox/outbox.service';
import { assertTransition, timestampFieldFor, type OrderStatus } from './order-state-machine';
import { calculatePricing } from './pricing.service';
import { parseScheduledAt, SchedulingError } from './scheduling';
import { computePromoDiscount, type PromoType } from '../promotions/promo-pricing';
import { promoCodes, promoRedemptions, promotions } from '../../database/schema/tenant/promotions';
import { assertModifierRules, type ModifierRule } from './modifier-rules';
import { normalizeCustomerPhone, resolveCustomerNameForInsert } from './customer-name';
import { isWithinWorkingHours, parseWorkingHours } from './working-hours';
import { readCourierLocation } from '../../common/redis/courier-location-cache';
import { LIVE_DELIVERY_STATUSES } from '../../common/geo/courier-location';
import { assertCancellable, cancelWindowMin } from './customer-cancel';
import { identityForOrderOwner } from './order-owner';
import type { CancelOrderDto, CreateOrderDto, CustomerCancelDto, OrderListQuery } from './dto/orders.dto';

type OrderRow = typeof orders.$inferSelect;
type OrderItemRow = typeof orderItems.$inferSelect;

export interface OrderResponse {
  id: string;
  orderNumber: number;
  status: OrderStatus;
  orderType: string;
  subtotal: string;
  discount: string;
  deliveryFee: string;
  total: string;
  comment: string | null;
  deliveryAddress: unknown;
  /** T07: предзаказ ко времени (ISO-8601|null); null — «сейчас». */
  scheduledAt: string | null;
  /** T07: QR-стол (DINE_IN); null — не заказ за столом. */
  tableId: string | null;
  /** T07: label стола из БД (tables.label — авторитетный, T06). */
  tableLabel: string | null;
  /** T07: промокод заказа (из promo_redemptions); null — без промокода. */
  promoCode: string | null;
  version: number;
  customerAccessToken?: string;
  /** Гостевые данные (join customers); null — если телефон не передавался. */
  customerName: string | null;
  customerPhone: string | null;
  /**
   * Позиция в активной очереди (L3, только getOrder): null — заказ не в
   * активной очереди (completedAt NOT NULL / нет позиции / другие эндпоинты).
   */
  queuePosition: number | null;
  /** Оценка минут из активной очереди (L3, только getOrder): null — как queuePosition. */
  estimatedMinutes: number | null;
  /** R1.1c: последняя точка курьера (Redis, TTL 120 с) при активной доставке. */
  lastCourierLocation?: { orderId: string; lat: number; lon: number; recordedAt: string } | null;
  createdAt: string;
  items: {
    id: string;
    productId: string | null;
    name: string;
    quantity: number;
    unitPrice: string;
    totalPrice: string;
    comment: string | null;
  }[];
}

const STAFF_ROLES = new Set(['TENANT_OWNER', 'MANAGER', 'STAFF', 'COURIER']);

@Injectable()
export class OrdersService {
  /**
   * Создание заказа: одна транзакция — цены-снапшоты, номер из seq,
   * очередь, доставка, апсерт клиента и outbox order.created.
   */
  async createOrder(tenantId: string, dto: CreateOrderDto): Promise<OrderResponse> {
    return withTenantTx(tenantId, async (tx) => {
      const settingsRows = await tx.select().from(tenantSettings).where(eq(tenantSettings.tenantId, tenantId)).limit(1);
      const settings = settingsRows[0];
      if (!settings) throw new AppError(ErrorCode.NOT_FOUND, 'Настройки точки не найдены');
      if (!settings.acceptsOrders) {
        throw new AppError(ErrorCode.ORDER_NOT_AVAILABLE, 'Точка временно не принимает заказы');
      }

      // Рабочие часы (Раздел 5): вне часов точка не принимает заказы.
      // Часы НЕ в формате массива окон (в т.ч. пустой массив []) → круглосуточно
      // (демо-сиды пишут []; см. src/modules/orders/working-hours.ts).
      const hours = parseWorkingHours(settings.workingHours);
      if (hours && !isWithinWorkingHours(hours, settings.timezone, new Date())) {
        throw new AppError(ErrorCode.ORDER_NOT_AVAILABLE, 'Точка не принимает заказы вне рабочих часов', {
          timezone: settings.timezone,
          workingHours: hours,
        });
      }

      const productIds = [...new Set(dto.items.map((i) => i.productId))];
      const productRows = await tx
        .select()
        .from(products)
        .where(
          and(
            eq(products.tenantId, tenantId),
            inArray(products.id, productIds),
            eq(products.isAvailable, true),
            isNull(products.deletedAt),
          ),
        );
      const productMap = new Map(productRows.map((p) => [p.id, p]));

      const missing = productIds.filter((id) => !productMap.has(id));
      if (missing.length > 0) {
        throw new AppError(ErrorCode.ORDER_NOT_AVAILABLE, 'Некоторые позиции недоступны', { unavailableProductIds: missing });
      }

      // Модификаторы: опции должны принадлежать модификаторам своих продуктов.
      const modifierRows = await tx.select().from(productModifiers).where(eq(productModifiers.tenantId, tenantId));
      const optionRows = await tx.select().from(modifierOptions).where(eq(modifierOptions.tenantId, tenantId));
      const modifierMap = new Map(modifierRows.map((m) => [m.id, m]));
      const optionMap = new Map(optionRows.map((o) => [o.id, o]));
      // Правила модификаторов продуктов (L5): обязательные и лимит maxSelect.
      const rulesByProduct = new Map<string, ModifierRule[]>();
      for (const m of modifierRows) {
        const list = rulesByProduct.get(m.productId) ?? [];
        list.push({ id: m.id, name: m.name, isRequired: m.isRequired, maxSelect: m.maxSelect });
        rulesByProduct.set(m.productId, list);
      }

      // Доставка: зона + расстояние (от centroid зоны — approximation).
      // Без lat/lon (только текст адреса) зона и дистанция пропускаются → базовый тариф.
      let deliveryDistance: number | null = null;
      const hasCoords =
        typeof dto.deliveryAddress?.lat === 'number' && typeof dto.deliveryAddress?.lon === 'number';
      if (dto.orderType === 'DELIVERY' && dto.deliveryAddress && hasCoords) {
        const zone = settings.deliveryZone;
        if (zone && !isInsideDeliveryZone({ lat: dto.deliveryAddress.lat!, lon: dto.deliveryAddress.lon! }, zone)) {
          throw new AppError(ErrorCode.DELIVERY_OUT_OF_ZONE, 'Адрес доставки вне зоны обслуживания', {
            address: dto.deliveryAddress,
          });
        }
        if (zone) {
          const centroid = polygonCentroid(zone);
          if (centroid) {
            deliveryDistance = roundMeters(distanceMeters({ lat: dto.deliveryAddress.lat!, lon: dto.deliveryAddress.lon! }, centroid));
          }
        }
      }

      const pricingItems = dto.items.map((item) => {
        const product = productMap.get(item.productId)!;
        let delta = 0;
        for (const sel of item.modifiers) {
          const option = optionMap.get(sel.optionId);
          const modifier = option ? modifierMap.get(option.modifierId) : undefined;
          if (!option || !modifier || modifier.productId !== product.id) {
            throw new AppError(ErrorCode.VALIDATION_ERROR, 'Невалидный модификатор для позиции', {
              productId: product.id,
              modifierId: sel.modifierId,
              optionId: sel.optionId,
            });
          }
          delta += option.priceDeltaKopecks;
        }
        // L5: после проверки принадлежности — правила модификаторов продукта
        // (обязательные выбраны; число опций не превышает maxSelect).
        assertModifierRules(item.modifiers, rulesByProduct.get(product.id) ?? []);
        return { quantity: item.quantity, unitPriceKopecks: product.priceKopecks, modifiersDeltaKopecks: delta };
      });

      // Адрес без координат (только текст): дистанция неизвестна → км = 0,
      // но базовый тариф всё равно применяется (контракт api-contract.md).
      const pricing = calculatePricing(
        pricingItems,
        dto.orderType,
        dto.orderType === 'DELIVERY' && dto.deliveryAddress
          ? {
              baseFeeKopecks: settings.deliveryBaseFeeKopecks,
              perKmKopecks: settings.deliveryPerKmKopecks,
              distanceMeters: deliveryDistance ?? 0,
            }
          : null,
      );

      if (settings.minOrderKopecks > 0 && pricing.subtotalKopecks < settings.minOrderKopecks) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'Сумма заказа ниже минимальной', {
          minOrder: kopecksToRubbles(settings.minOrderKopecks),
          subtotal: kopecksToRubbles(pricing.subtotalKopecks),
        });
      }

      // Предзаказ ко времени: валидируем окно (будущее, 15 мин … 7 дней).
      let scheduledAt: Date | null = null;
      if (dto.scheduledAt) {
        try {
          scheduledAt = parseScheduledAt(dto.scheduledAt);
        } catch (error) {
          const message =
            error instanceof SchedulingError ? error.message : 'Некорректное время предзаказа';
          throw new AppError(ErrorCode.VALIDATION_ERROR, message);
        }
      }

      // T06: стол QR-заказа валидируется в той же транзакции — существует,
      // active=true, принадлежит тенанту (FK 018 страхует от прямых записей).
      // tableLabel берём ИЗ БД (авторитетный label стола), клиентскому значению
      // не доверяем.
      let resolvedTableLabel: string | null = dto.tableLabel ?? null;
      if (dto.tableId) {
        const [table] = await tx
          .select({
            id: restaurantTables.id,
            label: restaurantTables.label,
            active: restaurantTables.active,
          })
          .from(restaurantTables)
          .where(and(eq(restaurantTables.id, dto.tableId), eq(restaurantTables.tenantId, tenantId)))
          .limit(1);
        if (!table) {
          throw new AppError(ErrorCode.VALIDATION_ERROR, 'Стол не найден');
        }
        if (!table.active) {
          throw new AppError(ErrorCode.VALIDATION_ERROR, 'Стол неактивен');
        }
        resolvedTableLabel = table.label;
      }

      // Промокод: валидируем и считаем скидку в той же транзакции заказа.
      let promoDiscountKopecks = 0;
      let appliedPromoCodeId: string | null = null;
      let appliedPromoCode: string | null = null;
      if (dto.promoCode) {
        const code = dto.promoCode.trim().toUpperCase();
        const promoRows = await tx
          .select({
            codeId: promoCodes.id,
            promotionId: promotions.id,
            type: promotions.type,
            value: promotions.value,
            minOrderKopecks: promotions.minOrderKopecks,
            maxDiscountKopecks: promotions.maxDiscountKopecks,
            startsAt: promotions.startsAt,
            endsAt: promotions.endsAt,
            active: promotions.active,
          })
          .from(promoCodes)
          .innerJoin(promotions, eq(promoCodes.promotionId, promotions.id))
          .where(and(eq(promoCodes.tenantId, tenantId), eq(promoCodes.code, code)))
          .limit(1);
        const promo = promoRows[0];
        const now = new Date();
        if (!promo || !promo.active) {
          throw new AppError(ErrorCode.VALIDATION_ERROR, 'Промокод недействителен');
        }
        if (promo.startsAt && now < promo.startsAt) {
          throw new AppError(ErrorCode.VALIDATION_ERROR, 'Акция ещё не началась');
        }
        if (promo.endsAt && now > promo.endsAt) {
          throw new AppError(ErrorCode.VALIDATION_ERROR, 'Срок действия промокода истёк');
        }
        if (promo.minOrderKopecks > pricing.subtotalKopecks) {
          throw new AppError(ErrorCode.VALIDATION_ERROR, 'Сумма заказа ниже минимальной для промокода');
        }
        // T01: атомарное погашение лимита — условный UPDATE в той же
        // tenant-транзакции (раньше: SELECT-проверка + отдельный UPDATE после
        // вставки заказа — две конкурентные транзакции обе проходили проверку
        // и инкрементилем до limit+1). Row-lock строки кода + READ COMMITTED
        // (EPQ): конкурентная транзакция ждёт лок, затем условие
        // перепроверяется на актуальной строке — при исчерпанном лимите
        // 0 строк → та же ошибка VALIDATION_ERROR. Инкремент откатится вместе
        // с транзакцией при любой более поздней ошибке (заказ/предметы).
        const [redeemed] = await tx
          .update(promoCodes)
          .set({ usedCount: sql`${promoCodes.usedCount} + 1` })
          .where(
            and(
              eq(promoCodes.id, promo.codeId),
              or(
                isNull(promoCodes.usageLimit),
                sql`${promoCodes.usedCount} < ${promoCodes.usageLimit}`,
              ),
            ),
          )
          .returning({ id: promoCodes.id });
        if (!redeemed) {
          throw new AppError(ErrorCode.VALIDATION_ERROR, 'Лимит использований промокода исчерпан');
        }
        promoDiscountKopecks = computePromoDiscount({
          rule: {
            type: promo.type as PromoType,
            value: promo.value,
            maxDiscountKopecks: promo.maxDiscountKopecks,
          },
          subtotalKopecks: pricing.subtotalKopecks,
          deliveryFeeKopecks: pricing.deliveryFeeKopecks,
        });
        appliedPromoCodeId = promo.codeId;
        appliedPromoCode = code;
      }

      // Клиент: запись по телефону с ЗАЩИТОЙ ИМЕНИ (4.2).
      // Имя фиксируется только при первой записи: ON CONFLICT DO NOTHING —
      // повторный заказ с тем же телефоном имя НЕ переписывает.
      // SELECT после DO NOTHING race-safe: конкурентная вставка ждёт
      // завершения первой по unique-индексу, поэтому строка всегда найдётся.
      let customerId: string | null = null;
      if (dto.customerPhone) {
        const phone = normalizeCustomerPhone(dto.customerPhone);
        await tx
          .insert(customers)
          .values({ tenantId, name: resolveCustomerNameForInsert(dto.customerName), phone, email: null })
          .onConflictDoNothing({ target: [customers.tenantId, customers.phone] });
        const [existing] = await tx
          .select({ id: customers.id })
          .from(customers)
          .where(and(eq(customers.tenantId, tenantId), eq(customers.phone, phone)));
        customerId = existing?.id ?? null;
      }

      // Номер заказа: атомарный UPDATE seq (не MAX+1!).
      const orderNumber = await nextOrderNumber(tx, tenantId);

      // Гостевой токен: plaintext возвращается ОДИН раз в ответе создания,
      // в БД — только sha256-хеш.
      const customerAccessToken = randomBytes(24).toString('base64url');
      const [order] = await tx
        .insert(orders)
        .values({
          tenantId,
          orderNumber,
          customerId,
          orderType: dto.orderType,
          subtotalKopecks: pricing.subtotalKopecks,
          discountKopecks: promoDiscountKopecks,
          deliveryFeeKopecks: pricing.deliveryFeeKopecks,
          totalKopecks: Math.max(0, pricing.totalKopecks - promoDiscountKopecks),
          comment: dto.comment ?? null,
          scheduledAt,
          tableId: dto.tableId ?? null,
          tableLabel: resolvedTableLabel,
          deliveryAddress: dto.orderType === 'DELIVERY' ? dto.deliveryAddress : null,
          customerAccessTokenHash: sha256Hex(customerAccessToken),
        })
        .returning();
      const created = order!;

      // Погашение промокода — атомарно с заказом (та же транзакция).
      // Инкремент used_count уже выполнен условным UPDATE на этапе валидации
      // промокода (T01); здесь — только запись факта погашения.
      if (appliedPromoCodeId) {
        await tx.insert(promoRedemptions).values({
          tenantId,
          promoCodeId: appliedPromoCodeId,
          orderId: created.id,
          customerId,
          discountKopecks: promoDiscountKopecks,
        });
      }

      const insertedItems: OrderItemRow[] = [];
      for (const [index, item] of dto.items.entries()) {
        const product = productMap.get(item.productId)!;
        const pricingInput = pricingItems[index]!;
        const snapshotModifiers = item.modifiers.flatMap((sel) => {
          const option = optionMap.get(sel.optionId)!;
          const modifier = modifierMap.get(option.modifierId)!;
          return [{ modifierId: modifier.id, optionId: option.id, name: option.name, priceDeltaKopecks: option.priceDeltaKopecks }];
        });
        const [row] = await tx
          .insert(orderItems)
          .values({
            orderId: created.id,
            productId: product.id,
            productNameSnapshot: product.name,
            quantity: item.quantity,
            unitPriceKopecksSnapshot: pricingInput.unitPriceKopecks,
            modifiers: snapshotModifiers,
            totalPriceKopecks: pricingInput.quantity * (pricingInput.unitPriceKopecks + pricingInput.modifiersDeltaKopecks),
            comment: item.comment ?? null,
          })
          .returning();
        insertedItems.push(row!);
      }

      if (dto.orderType === 'DELIVERY') {
        await tx.insert(deliveryOrders).values({
          tenantId,
          orderId: created.id,
          status: 'WAITING',
          pickupAddress: { text: 'Точка выдачи' },
          deliveryAddress: dto.deliveryAddress ?? {},
          distanceMeters: deliveryDistance,
          estimatedMinutes: estimateDeliveryMinutes(deliveryDistance),
          feeKopecks: pricing.deliveryFeeKopecks,
        });
      }

      await writeOutboxEvent(tx, {
        eventType: 'order.created',
        aggregateType: 'order',
        aggregateId: created.id,
        tenantId,
        payload: {
          v: 1,
          orderId: created.id,
          orderNumber: created.orderNumber,
          customerId,
          totalKopecks: created.totalKopecks,
          orderType: created.orderType,
        },
      });

      return {
        ...toOrderResponse(created, insertedItems, {
          customer: dto.customerPhone ? { name: dto.customerName ?? 'Гость', phone: dto.customerPhone } : null,
          promoCode: appliedPromoCode,
        }),
        // Единственный раз, когда plaintext-токен покидает сервер.
        customerAccessToken,
      };
    });
  }

  /** Список заказов (персонал): фильтр по статусу + пагинация. */
  async listOrders(tenantId: string, query: OrderListQuery): Promise<{ items: OrderResponse[]; total: number }> {
    return withTenantTx(tenantId, async (tx) => {
      const conditions = [eq(orders.tenantId, tenantId)];
      if (query.status) conditions.push(eq(orders.status, query.status));

      const rows = await tx
        .select()
        .from(orders)
        .where(and(...conditions))
        .orderBy(desc(orders.createdAt))
        .limit(query.pageSize)
        .offset((query.page - 1) * query.pageSize);

      const countRows = await tx.select({ count: count() }).from(orders).where(and(...conditions));

      // Позиции/модификаторы подтягиваем пачкой для списка.
      const ids = rows.map((r) => r.id);
      const items = ids.length
        ? await tx.select().from(orderItems).where(inArray(orderItems.orderId, ids)).orderBy(asc(orderItems.createdAt))
        : [];

      // Клиенты пачкой (имя/телефон гостя).
      const customerIds = [...new Set(rows.map((r) => r.customerId).filter((id): id is string => id !== null))];
      const customerRows = customerIds.length
        ? await tx.select().from(customers).where(inArray(customers.id, customerIds))
        : [];
      const customerMap = new Map(customerRows.map((c) => [c.id, { name: c.name, phone: c.phone }]));

      // Промокоды пачкой (T07) — из promo_redemptions (фактическое хранилище).
      const promoMap = await fetchPromoCodes(tx, ids);

      return {
        items: rows.map((row) =>
          toOrderResponse(row, items.filter((i) => i.orderId === row.id), {
            customer: row.customerId ? (customerMap.get(row.customerId) ?? null) : null,
            promoCode: promoMap.get(row.id) ?? null,
          }),
        ),
        total: countRows[0]?.count ?? 0,
      };
    });
  }

  /**
   * Просмотр заказа: персонал — по JWT; гость — только по customerAccessToken.
   * L3: additionally returns queuePosition/estimatedMinutes from the ACTIVE
   * queue position (null — the order is not in the active queue).
   */
  async getOrder(
    tenantId: string,
    orderId: string,
    access: { userRole: string | null; token: string | null },
  ): Promise<OrderResponse> {
    return withTenantTx(tenantId, async (tx) => {
      // L3: LEFT JOIN активной позиции очереди — queue_items.orderId уникален
      // (максимум одна строка); completedAt IS NULL = заказ ещё в работе.
      const rows = await tx
        .select({ order: orders, queuePosition: queueItems.position, estimatedMinutes: queueItems.estimatedMinutes })
        .from(orders)
        .leftJoin(queueItems, and(eq(queueItems.orderId, orders.id), isNull(queueItems.completedAt)))
        .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
        .limit(1);
      const row = rows[0];
      if (!row) throw new AppError(ErrorCode.NOT_FOUND, 'Заказ не найден');
      const order = row.order;

      const isStaff = access.userRole !== null && STAFF_ROLES.has(access.userRole);
      // Гостевой доступ: sha256(token) сверяется с хеш-колонкой (plaintext в БД не храним).
      // S15: constant-time сравнение (hexEquals), не ===.
      if (!isStaff) {
        const hashMatch = access.token !== null && order.customerAccessTokenHash !== null && hexEquals(sha256Hex(access.token), order.customerAccessTokenHash);
        if (!hashMatch) {
          throw new AppError(ErrorCode.FORBIDDEN, 'Нет доступа к заказу (нужен customerAccessToken)');
        }
      }

      const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, order.id)).orderBy(asc(orderItems.createdAt));
      const customer = await fetchCustomer(tx, order.customerId);

      // R1.1c: last-point живёт в Redis (TTL 120 с) и отдаётся только при
      // активной доставке. История трека НЕ хранится.
      let lastCourierLocation: OrderResponse['lastCourierLocation'] = null;
      const [delivery] = await tx
        .select({ id: deliveryOrders.id, status: deliveryOrders.status })
        .from(deliveryOrders)
        .where(eq(deliveryOrders.orderId, order.id))
        .limit(1);
      if (delivery && (LIVE_DELIVERY_STATUSES as readonly string[]).includes(delivery.status)) {
        lastCourierLocation = await readCourierLocation(tenantId, delivery.id);
      }

      return toOrderResponse(order, items, {
        customer,
        queue: row.queuePosition !== null ? { position: row.queuePosition, estimatedMinutes: row.estimatedMinutes ?? 0 } : null,
        lastCourierLocation,
        promoCode: await fetchPromoCode(tx, order.id),
      });
    });
  }

  /**
   * Смена статуса: FOR UPDATE + оптимистичная version; side-эффекты очереди
   * и доставки; outbox order.status_changed в той же транзакции.
   */
  async updateStatus(tenantId: string, orderId: string, to: OrderStatus, version: number): Promise<OrderResponse> {
    return withTenantTx(tenantId, async (tx) => {
      // Переходы, трогающие очередь, берут tenant-лок очереди ПЕРВЫМ
      // (правило порядка локов — см. database/tenant-lock.ts; deadlock-free).
      // READY — тоже закрывает позицию (B: ручной PATCH не оставляет зомби).
      if (to === 'CONFIRMED' || to === 'COOKING' || to === 'COMPLETED' || to === 'READY') {
        await lockTenantQueue(tx, tenantId);
      }
      const locked = await tx
        .select()
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
        .for('update')
        .limit(1);
      const order = locked[0];
      if (!order) throw new AppError(ErrorCode.NOT_FOUND, 'Заказ не найден');
      if (order.version !== version) {
        throw new AppError(ErrorCode.ORDER_VERSION_CONFLICT, 'Заказ уже изменён, обновите данные', {
          currentVersion: order.version,
        });
      }

      assertTransition(order.status, to);

      if (to === 'DELIVERING') {
        if (order.orderType !== 'DELIVERY') {
          throw new AppError(ErrorCode.ORDER_INVALID_TRANSITION, 'DELIVERING возможен только для заказов доставки');
        }
        const delivery = await tx
          .select({ courierId: deliveryOrders.courierId })
          .from(deliveryOrders)
          .where(eq(deliveryOrders.orderId, order.id))
          .limit(1);
        if (!delivery[0]?.courierId) {
          throw new AppError(ErrorCode.ORDER_INVALID_TRANSITION, 'Для DELIVERING нужен назначенный курьер');
        }
        await tx
          .update(deliveryOrders)
          .set({ status: 'DELIVERING' })
          .where(eq(deliveryOrders.orderId, order.id));
      }

      // Очередь: CONFIRMED → позиция; COOKING → startedAt; READY → закрытие
      // активной позиции (B). Любое изменение активной очереди дополняется
      // outbox queue.updated в той же транзакции (доска кухни живьём +
      // fan-out позиций гостям — без него доска и трекинг гостя не
      // обновляются при подтверждении/старте/закрытии).
      if (to === 'CONFIRMED') {
        const created = await ensureQueueItem(tx, tenantId, order.id);
        if (created) await emitQueueUpdated(tx, tenantId);
      } else if (to === 'COOKING') {
        const started = await tx
          .update(queueItems)
          .set({ startedAt: new Date() })
          .where(and(eq(queueItems.orderId, order.id), isNull(queueItems.startedAt)))
          .returning({ id: queueItems.id });
        if (started.length > 0) await emitQueueUpdated(tx, tenantId);
      } else if (to === 'READY') {
        // B (зомби-позиция): ручной PATCH COOKING→READY закрывает активную
        // позицию тем же паттерном, что COMPLETED/advance — иначе готовый
        // заказ оставался в очереди (доска и getOrder показывали позицию).
        // Delivery/платежи на READY НЕ трогаются (это семантика COMPLETED).
        const closed = await tx
          .update(queueItems)
          .set({ completedAt: new Date() })
          .where(and(eq(queueItems.orderId, order.id), isNull(queueItems.completedAt)))
          .returning({ id: queueItems.id });
        // T11: плотная перенумерация — оставшиеся позиции получают свежие ранги
        // до fan-out (иначе гость видит «дырявый» номер закрытых позиций).
        if (closed.length > 0) {
          await renumberActiveQueue(tx, tenantId);
          await emitQueueUpdated(tx, tenantId);
        }
      }

      const patch: Partial<typeof orders.$inferInsert> = {
        status: to,
        version: order.version + 1,
        updatedAt: new Date(),
      };
      const tsField = timestampFieldFor(to);
      if (tsField) patch[tsField] = new Date();

      if (to === 'COMPLETED') {
        const closed = await tx
          .update(queueItems)
          .set({ completedAt: new Date() })
          .where(and(eq(queueItems.orderId, order.id), isNull(queueItems.completedAt)))
          .returning({ id: queueItems.id });
        await tx
          .update(deliveryOrders)
          .set({ status: 'DELIVERED', deliveredAt: new Date() })
          .where(and(eq(deliveryOrders.orderId, order.id), eq(deliveryOrders.status, 'DELIVERING')));
        // Наличный платёж закрывается автоматически при выдаче/доставке.
        await tx
          .update(payments)
          .set({ status: 'PAID', paidAt: new Date(), updatedAt: new Date() })
          .where(and(eq(payments.orderId, order.id), eq(payments.method, 'CASH'), eq(payments.status, 'PENDING')));
        // T11: плотная перенумерация перед fan-out (как в ветке READY).
        if (closed.length > 0) {
          await renumberActiveQueue(tx, tenantId);
          await emitQueueUpdated(tx, tenantId);
        }
      }

      const [updated] = await tx.update(orders).set(patch).where(eq(orders.id, order.id)).returning();

      await writeOutboxEvent(tx, {
        eventType: 'order.status_changed',
        aggregateType: 'order',
        aggregateId: order.id,
        tenantId,
        payload: { v: 1, orderId: order.id, orderNumber: order.orderNumber, from: order.status, to },
      });

      const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, order.id)).orderBy(asc(orderItems.createdAt));
      const customer = await fetchCustomer(tx, updated!.customerId);
      return toOrderResponse(updated!, items, { customer, promoCode: await fetchPromoCode(tx, updated!.id) });
    });
  }

  /**
   * Отмена: из любого активного статуса; очередь и доставка закрываются.
   * T04: PAID-платёж → refund.requested в той же транзакции (зеркало
   * cancelByCustomer); PENDING-платёж → FAILED.
   */
  async cancelOrder(tenantId: string, orderId: string, dto: CancelOrderDto): Promise<OrderResponse> {
    return withTenantTx(tenantId, async (tx) => {
      // Отмена закрывает позицию очереди — лок очереди ПЕРВЫМ (deadlock-free).
      await lockTenantQueue(tx, tenantId);
      const locked = await tx
        .select()
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
        .for('update')
        .limit(1);
      const order = locked[0];
      if (!order) throw new AppError(ErrorCode.NOT_FOUND, 'Заказ не найден');
      if (dto.version !== undefined && order.version !== dto.version) {
        throw new AppError(ErrorCode.ORDER_VERSION_CONFLICT, 'Заказ уже изменён', {
          currentVersion: order.version,
        });
      }

      assertTransition(order.status, 'CANCELLED');

      await tx
        .update(orders)
        .set({ status: 'CANCELLED', cancelledAt: new Date(), cancelReason: dto.reason ?? null, version: order.version + 1, updatedAt: new Date() })
        .where(eq(orders.id, order.id));

      const closedQueue = await tx
        .update(queueItems)
        .set({ completedAt: new Date() })
        .where(and(eq(queueItems.orderId, order.id), isNull(queueItems.completedAt)))
        .returning({ id: queueItems.id });

      await tx
        .update(deliveryOrders)
        .set({ status: 'CANCELLED' })
        .where(and(eq(deliveryOrders.orderId, order.id), eq(deliveryOrders.status, 'WAITING')));

      await tx
        .update(payments)
        .set({ status: 'FAILED', updatedAt: new Date() })
        .where(and(eq(payments.orderId, order.id), eq(payments.status, 'PENDING')));

      // T04: отмена менеджером ОПЛАЧЕННОГО заказа → refund.requested (в той же
      // транзакции). Зеркало cancelByCustomer: refund-процессор идемпотентен по
      // платежу (WHERE status=PAID), повторная отмена не создаёт второе событие
      // (status-guard заказа — вторая отмена даёт 409).
      const paid = await tx
        .select({ id: payments.id })
        .from(payments)
        .where(and(eq(payments.orderId, order.id), eq(payments.status, 'PAID')))
        .limit(1);
      if (paid.length > 0) {
        await writeOutboxEvent(tx, {
          eventType: 'refund.requested',
          aggregateType: 'payment',
          aggregateId: paid[0]!.id,
          tenantId,
          payload: { v: 1, paymentId: paid[0]!.id, orderId: order.id, totalKopecks: order.totalKopecks },
        });
      }

      await writeOutboxEvent(tx, {
        eventType: 'order.cancelled',
        aggregateType: 'order',
        aggregateId: order.id,
        tenantId,
        payload: { v: 1, orderId: order.id, orderNumber: order.orderNumber, reason: dto.reason ?? null },
      });

      // Позиция очереди закрыта — доска кухни и трекинг обновляются живьём.
      // T11: плотная перенумерация оставшихся позиций до fan-out.
      if (closedQueue.length > 0) {
        await renumberActiveQueue(tx, tenantId);
        await emitQueueUpdated(tx, tenantId);
      }

      const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, order.id)).orderBy(asc(orderItems.createdAt));
      const [updated] = await tx.select().from(orders).where(eq(orders.id, order.id)).limit(1);
      const customer = await fetchCustomer(tx, updated!.customerId);
      return toOrderResponse(updated!, items, { customer, promoCode: await fetchPromoCode(tx, updated!.id) });
    });
  }

  /**
   * R1.5a: отмена заказа клиентом — только CREATED/CONFIRMED в окне
   * (tenant_settings.cancel_settings.cancelWindowMin, дефолт 5 мин).
   * Владелец: CUSTOMER-JWT (по email/телефону his карточки) либо guest token.
   * В одной транзакции: статус/version, очередь, доставка WAITING → CANCELLED
   * (зеркало стафф-пути, T05), PENDING-платёж → FAILED (T05), outbox
   * status_changed + queue.updated; оплаченный заказ → refund.requested
   * (stub-процессор).
   */
  async cancelByCustomer(
    tenantId: string,
    orderId: string,
    dto: CustomerCancelDto,
    access: { userId: string | null; role: string | null; token: string | null },
  ): Promise<OrderResponse> {
    return withTenantTx(tenantId, async (tx) => {
      await lockTenantQueue(tx, tenantId);
      const locked = await tx
        .select()
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
        .for('update')
        .limit(1);
      const order = locked[0];
      if (!order) throw new AppError(ErrorCode.NOT_FOUND, 'Заказ не найден');

      // Владение: или гостевой токен, или CUSTOMER с совпадающей карточкой.
      // S15: constant-time сравнение (hexEquals), не ===.
      if (access.role !== 'CUSTOMER') {
        const hashMatch =
          access.token !== null &&
          order.customerAccessTokenHash !== null &&
          hexEquals(sha256Hex(access.token), order.customerAccessTokenHash);
        if (!hashMatch) throw new AppError(ErrorCode.NOT_FOUND, 'Заказ не найден');
      } else {
        if (!access.userId) throw new AppError(ErrorCode.UNAUTHORIZED, 'Требуется авторизация');
        const identity = await identityForOrderOwner(access.userId, tenantId);
        if (!identity) throw new AppError(ErrorCode.NOT_FOUND, 'Заказ не найден');
        const card = order.customerId
          ? (
              await tx
                .select({ email: customers.email, phone: customers.phone })
                .from(customers)
                .where(eq(customers.id, order.customerId))
                .limit(1)
            )[0]
          : undefined;
        const matches =
          card !== undefined &&
          ((identity.email !== null && card.email?.toLowerCase() === identity.email.toLowerCase()) ||
            (identity.phone !== null && card.phone === identity.phone));
        if (!matches) throw new AppError(ErrorCode.NOT_FOUND, 'Заказ не найден');
      }

      const [settings] = await tx
        .select({ cancelSettings: tenantSettings.cancelSettings })
        .from(tenantSettings)
        .where(eq(tenantSettings.tenantId, tenantId))
        .limit(1);
      assertCancellable(
        {
          status: order.status,
          createdAt: order.createdAt,
          reason: dto.reason,
          version: dto.version,
          currentVersion: order.version,
        },
        cancelWindowMin(settings?.cancelSettings),
      );

      const [updated] = await tx
        .update(orders)
        .set({
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancelReason: dto.reason.trim(),
          version: order.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(orders.id, order.id))
        .returning();

      const closedQueue = await tx
        .update(queueItems)
        .set({ completedAt: new Date() })
        .where(and(eq(queueItems.orderId, order.id), isNull(queueItems.completedAt)))
        .returning({ id: queueItems.id });
      // T11: плотная перенумерация оставшихся позиций до fan-out (как в cancelOrder).
      if (closedQueue.length > 0) {
        await renumberActiveQueue(tx, tenantId);
        await emitQueueUpdated(tx, tenantId);
      }

      // T05: зеркало стафф-пути — курьерская доска не должна показывать доставку
      // отменённого заказа (WAITING → CANCELLED; ASSIGNED/DELIVERING не трогаем —
      // как и в cancelOrder).
      await tx
        .update(deliveryOrders)
        .set({ status: 'CANCELLED' })
        .where(and(eq(deliveryOrders.orderId, order.id), eq(deliveryOrders.status, 'WAITING')));

      // T05: висячий PENDING-платёж гасится (как в cancelOrder); PAID остаётся
      // PAID до refund-процессора (REFUNDED).
      await tx
        .update(payments)
        .set({ status: 'FAILED', updatedAt: new Date() })
        .where(and(eq(payments.orderId, order.id), eq(payments.status, 'PENDING')));

      await writeOutboxEvent(tx, {
        eventType: 'order.status_changed',
        aggregateType: 'order',
        aggregateId: order.id,
        tenantId,
        payload: { v: 1, orderId: order.id, orderNumber: order.orderNumber, from: order.status, to: 'CANCELLED' },
      });

      const paid = await tx
        .select({ id: payments.id })
        .from(payments)
        .where(and(eq(payments.orderId, order.id), eq(payments.status, 'PAID')))
        .limit(1);
      if (paid.length > 0) {
        await writeOutboxEvent(tx, {
          eventType: 'refund.requested',
          aggregateType: 'payment',
          aggregateId: paid[0]!.id,
          tenantId,
          payload: { v: 1, paymentId: paid[0]!.id, orderId: order.id, totalKopecks: order.totalKopecks },
        });
      }

      const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, order.id)).orderBy(asc(orderItems.createdAt));
      const customer = await fetchCustomer(tx, updated!.customerId);
      return toOrderResponse(updated!, items, { customer, promoCode: await fetchPromoCode(tx, updated!.id) });
    });
  }
}

/** Данные клиента для OrderResponse (join tenant.customers). */
async function fetchCustomer(tx: TenantTx, customerId: string | null): Promise<{ name: string; phone: string } | null> {
  if (!customerId) return null;
  const rows = await tx
    .select({ name: customers.name, phone: customers.phone })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  return rows[0] ? { name: rows[0].name, phone: rows[0].phone } : null;
}

/**
 * T07: промокод заказа — из фактического хранилища погашений
 * (promo_redemptions ⋈ promo_codes); новой колонки orders не заводим.
 */
async function fetchPromoCode(tx: TenantTx, orderId: string): Promise<string | null> {
  const [row] = await tx
    .select({ code: promoCodes.code })
    .from(promoRedemptions)
    .innerJoin(promoCodes, eq(promoRedemptions.promoCodeId, promoCodes.id))
    .where(eq(promoRedemptions.orderId, orderId))
    .limit(1);
  return row?.code ?? null;
}

/** T07: промокоды пачкой для списка заказов (один запрос вместо N). */
async function fetchPromoCodes(tx: TenantTx, orderIds: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (orderIds.length === 0) return map;
  const rows = await tx
    .select({ orderId: promoRedemptions.orderId, code: promoCodes.code })
    .from(promoRedemptions)
    .innerJoin(promoCodes, eq(promoRedemptions.promoCodeId, promoCodes.id))
    .where(inArray(promoRedemptions.orderId, orderIds));
  for (const row of rows) if (row.orderId) map.set(row.orderId, row.code);
  return map;
}

/**
 * Атомарная выдача номера: UPDATE ... RETURNING (никакого MAX+1 в обход лока).
 * F1: значение — GREATEST(seq+1, MAX(order_number)+1): самовосстановление при
 * рассинхронизации seq (прямые вставки в обход сервиса в старых БД/сидах давали
 * duplicate key 500 на каждом заказе).
 */
async function nextOrderNumber(tx: TenantTx, tenantId: string): Promise<number> {
  const rows = await tx
    .update(orderNumberSeq)
    .set({
      lastNumber: sql`GREATEST(${orderNumberSeq.lastNumber} + 1, COALESCE((SELECT MAX(${orders.orderNumber}) FROM ${orders} WHERE ${orders.tenantId} = ${tenantId}), 0) + 1)`,
    })
    .where(eq(orderNumberSeq.tenantId, tenantId))
    .returning({ lastNumber: orderNumberSeq.lastNumber });
  if (rows[0]) return rows[0].lastNumber;

  // Seq-строка отсутствует (теоретически) — заводим с 1.
  await tx.insert(orderNumberSeq).values({ tenantId, lastNumber: 1 }).onConflictDoNothing();
  const retry = await tx
    .select({ lastNumber: orderNumberSeq.lastNumber })
    .from(orderNumberSeq)
    .where(eq(orderNumberSeq.tenantId, tenantId))
    .limit(1);
  return retry[0]?.lastNumber ?? 1;
}

/**
 * T11: плотная перенумерация активных позиций очереди (1..N по текущему
 * порядку). После закрытия позиции оставшиеся записи не должны нести старые
 * номера с «дырами» (гость видел «позиция 7» при двух активных) — ранг
 * пересчитывается при каждом закрытии, в той же транзакции под локом
 * очереди, ДО emitQueueUpdated (fan-out нести свежий снапшот).
 * Зеркало recomputeInTx в queue.service (advance/complete).
 */
async function renumberActiveQueue(tx: TenantTx, tenantId: string): Promise<void> {
  const rows = await tx
    .select({ id: queueItems.id, position: queueItems.position })
    .from(queueItems)
    .where(and(eq(queueItems.tenantId, tenantId), isNull(queueItems.completedAt)))
    .orderBy(asc(queueItems.position));
  for (const [index, item] of rows.entries()) {
    if (item.position !== index + 1) {
      await tx.update(queueItems).set({ position: index + 1 }).where(eq(queueItems.id, item.id));
    }
  }
}

/**
 * Снимок активной очереди → outbox queue.updated (та же транзакция).
 * Диспетчер: /staff получает queue:updated (доска перерисовывается),
 * каждому заказу из positions[] — fan-out order:queue_position (/client).
 */
async function emitQueueUpdated(tx: TenantTx, tenantId: string): Promise<void> {
  const rows = await tx
    .select({ orderId: queueItems.orderId, position: queueItems.position, eta: queueItems.estimatedMinutes })
    .from(queueItems)
    .where(and(eq(queueItems.tenantId, tenantId), isNull(queueItems.completedAt)))
    .orderBy(asc(queueItems.position));
  await writeOutboxEvent(tx, {
    eventType: 'queue.updated',
    aggregateType: 'queue',
    aggregateId: tenantId,
    tenantId,
    payload: { v: 1, tenantId, positions: rows.map((r) => ({ orderId: r.orderId, position: r.position, eta: r.eta })) },
  });
}

/** Создаёт позицию очереди при CONFIRMED; true — если позиция создана. */
async function ensureQueueItem(tx: TenantTx, tenantId: string, orderId: string): Promise<boolean> {
  const existing = await tx.select({ id: queueItems.id }).from(queueItems).where(eq(queueItems.orderId, orderId)).limit(1);
  if (existing[0]) return false;

  const depthRows = await tx
    .select({ maxPos: sql<number>`COALESCE(MAX(${queueItems.position}), 0)` })
    .from(queueItems)
    .where(and(eq(queueItems.tenantId, tenantId), isNull(queueItems.completedAt)));
  const nextPosition = (depthRows[0]?.maxPos ?? 0) + 1;

  await tx.insert(queueItems).values({ tenantId, orderId, position: nextPosition, estimatedMinutes: 10 });
  return true;
}

function estimateDeliveryMinutes(distanceMeters: number | null): number {
  // Скорость курьера ~30 км/ч → 2 мин/км + 5 мин на оформление.
  const km = (distanceMeters ?? 0) / 1000;
  return Math.round(km * 2) + 5;
}

/** Centroid первого кольца зоны (упрощение для расчёта distances). */
function polygonCentroid(zone: unknown): GeoPoint | null {
  if (!zone || typeof zone !== 'object') return null;
  const coords = (zone as { coordinates?: unknown }).coordinates;
  if (!Array.isArray(coords) || !Array.isArray(coords[0])) return null;
  const ring = coords[0] as number[][];
  if (ring.length === 0) return null;
  let lat = 0;
  let lon = 0;
  for (const point of ring) {
    lon += point[0] ?? 0;
    lat += point[1] ?? 0;
  }
  return { lat: lat / ring.length, lon: lon / ring.length };
}

function toOrderResponse(
  order: OrderRow,
  items: OrderItemRow[],
  opts: {
    customer?: { name: string; phone: string } | null;
    /** Активная позиция очереди (L3); null/отсутствует — заказ не в очереди. */
    queue?: { position: number; estimatedMinutes: number } | null;
    /** R1.1c: последняя точка курьера (только getOrder). */
    lastCourierLocation?: OrderResponse['lastCourierLocation'];
    /** T07: промокод заказа (fetchPromoCode/fetchPromoCodes); null — без промокода. */
    promoCode?: string | null;
  },
): OrderResponse {
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    status: order.status,
    orderType: order.orderType,
    subtotal: kopecksToRubbles(order.subtotalKopecks),
    discount: kopecksToRubbles(order.discountKopecks),
    deliveryFee: kopecksToRubbles(order.deliveryFeeKopecks),
    total: kopecksToRubbles(order.totalKopecks),
    comment: order.comment,
    deliveryAddress: order.deliveryAddress,
    scheduledAt: order.scheduledAt?.toISOString() ?? null,
    tableId: order.tableId,
    tableLabel: order.tableLabel,
    promoCode: opts.promoCode ?? null,
    version: order.version,
    customerName: opts.customer?.name ?? null,
    customerPhone: opts.customer?.phone ?? null,
    queuePosition: opts.queue?.position ?? null,
    estimatedMinutes: opts.queue?.estimatedMinutes ?? null,
    lastCourierLocation: opts.lastCourierLocation ?? null,
    createdAt: order.createdAt.toISOString(),
    items: items.map((item) => ({
      id: item.id,
      productId: item.productId,
      name: item.productNameSnapshot,
      quantity: item.quantity,
      unitPrice: kopecksToRubbles(item.unitPriceKopecksSnapshot),
      totalPrice: kopecksToRubbles(item.totalPriceKopecks),
      comment: item.comment,
    })),
  };
}

export { calculatePricing };