import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, avg, count, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { withTenantTx, type TenantTx } from '../../database/with-tenant-tx';
import { deliveryOrders } from '../../database/schema/tenant/delivery-orders';
import { saveCourierLocation, readCourierLocation } from '../../common/redis/courier-location-cache';
import { couriers } from '../../database/schema/tenant/couriers';
import { courierRatings } from '../../database/schema/tenant/courier-ratings';
import { customers } from '../../database/schema/tenant/customers';
import { orders } from '../../database/schema/tenant/orders';
import { tenantSettings } from '../../database/schema/tenant/tenant-settings';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { ceilDiv, kopecksToRubbles } from '../../common/money/money';
import { distanceMeters, roundMeters, type GeoPoint } from '../../common/geo/haversine';
import { isInsideDeliveryZone } from '../../common/geo/zone';
import { writeOutboxEvent } from '../outbox/outbox.service';
import { ORDER_TRANSITIONS, timestampFieldFor } from '../orders/order-state-machine';
import { assertCanTrack, isValidCoordinate } from './courier-location';
import { ClientGateway } from '../realtime/client.gateway';
import { OrderAccessService } from '../realtime/order-access.service';

export interface DeliveryResponse {
  /** R1.1a: алиас id — курьерскому PWA удобнее явное имя. */
  deliveryId: string;
  id: string;
  orderId: string;
  status: string;
  courierId: string | null;
  courierName: string | null;
  /** R1.1a: клиент заказа (из карточки customers; null — гость без карточки). */
  customerName: string | null;
  customerPhone: string | null;
  distanceMeters: number | null;
  estimatedMinutes: number | null;
  actualMinutes: number | null;
  fee: string;
  /** R1.1a: тариф доставки строкой (тот же feeKopecks; fee оставлен для совместимости). */
  tariff: string;
  /** R1.1a: сумма заказа строкой (orders.totalKopecks). */
  amount: string;
  deliveryAddress: unknown;
  /** R1.1a: текст адреса/координаты, распарсенные из deliveryAddress jsonb. */
  deliveryAddressText: string | null;
  lat: number | null;
  lon: number | null;
  createdAt: string;
  assignedAt: string | null;
  pickedUpAt: string | null;
  deliveredAt: string | null;
}

/** R1.1c: живая позиция курьера (градусы + таймстемп записи). */
export interface CourierLocationResponse {
  orderId: string;
  lat: number;
  lon: number;
  recordedAt: string;
}

/** R1.1a: деталь назначения — те же поля + история статусов (по таймстампам). */
export interface DeliveryDetailResponse extends DeliveryResponse {
  history: Array<{ status: string; at: string }>;
}

/** R1.1a: заработок курьера за период (деньги — строки; чаевые пока 0). */
export interface CourierEarnings {
  deliveriesCount: number;
  totalTariff: string;
  totalTips: string;
  total: string;
  period: { from: string; to: string };
}

/** Допустимые переходы статусов доставки (чистая карта). */
export const DELIVERY_TRANSITIONS: Record<string, readonly string[]> = {
  WAITING: ['ASSIGNED', 'CANCELLED'],
  ASSIGNED: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERING', 'CANCELLED'],
  DELIVERING: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

/** Рейтинг курьера для API: отображаемый (override или AVG оценок) + счётчик. */
export interface CourierRatingSummary {
  ratingHundredths: number | null;
  ratingCount: number;
  ratingOverrideHundredths: number | null;
}

export interface CourierListItem {
  id: string;
  name: string;
  phone: string;
  status: string;
  currentOrderId: string | null;
  ratingHundredths: number | null;
  ratingCount: number;
  ratingOverrideHundredths: number | null;
}

/** AVG оценок клиентов по курьеру (оценки привязаны к доставкам с курьером). */
async function fetchRatingAggregates(tx: TenantTx, tenantId: string): Promise<Map<string, { avgStars: number; count: number }>> {
  const rows = await tx
    .select({
      courierId: deliveryOrders.courierId,
      avgStars: avg(courierRatings.stars),
      cnt: count(courierRatings.id),
    })
    .from(courierRatings)
    .innerJoin(deliveryOrders, eq(courierRatings.deliveryId, deliveryOrders.id))
    .where(and(eq(courierRatings.tenantId, tenantId), sql`${deliveryOrders.courierId} IS NOT NULL`))
    .groupBy(deliveryOrders.courierId);
  return new Map(rows.filter((r) => r.courierId !== null).map((r) => [r.courierId!, { avgStars: Number(r.avgStars ?? 0), count: Number(r.cnt ?? 0) }]));
}

function toCourierListItem(row: typeof couriers.$inferSelect, aggregates: Map<string, { avgStars: number; count: number }>): CourierListItem {
  const agg = aggregates.get(row.id);
  const autoHundredths = agg && agg.count > 0 ? Math.round(agg.avgStars * 100) : null;
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    status: row.status,
    currentOrderId: row.currentOrderId,
    ratingHundredths: row.ratingOverrideHundredths ?? autoHundredths,
    ratingCount: agg?.count ?? 0,
    ratingOverrideHundredths: row.ratingOverrideHundredths,
  };
}

@Injectable()
export class DeliveryService {
  private readonly logger = new Logger(DeliveryService.name);

  constructor(
    @Inject(ClientGateway) private readonly clientGateway: ClientGateway,
    @Inject(OrderAccessService) private readonly orderAccess: OrderAccessService,
  ) {}

  /** Задания доставки (WAITING/ASSIGNED/DELIVERING) — для курьеров и планшета. */
  async listDeliveries(tenantId: string, filter?: { courierId?: string }): Promise<DeliveryResponse[]> {
    return withTenantTx(tenantId, async (tx) => {
      const conditions = [eq(deliveryOrders.tenantId, tenantId)];
      if (filter?.courierId) {
        // R1.1b: курьер видит свои задания И свободные WAITING (иначе принять нечего).
        conditions.push(
          sql`(${deliveryOrders.courierId} = ${filter.courierId} OR (${deliveryOrders.status} = 'WAITING' AND ${deliveryOrders.courierId} IS NULL))`,
        );
      } else conditions.push(sql`${deliveryOrders.status} IN ('WAITING', 'ASSIGNED', 'DELIVERING')`);

      const rows = await tx
        .select()
        .from(deliveryOrders)
        .where(and(...conditions))
        .orderBy(desc(deliveryOrders.createdAt))
        .limit(100);

      const courierRows = await tx.select().from(couriers).where(eq(couriers.tenantId, tenantId));
      const courierMap = new Map(courierRows.map((c) => [c.id, c]));
      const enrichments = await fetchEnrichments(tx, tenantId, rows);

      return rows.map((row) =>
        toResponse(row, row.courierId ? (courierMap.get(row.courierId)?.name ?? null) : null, enrichments.get(row.orderId)),
      );
    });
  }

  /**
   * R1.1a: деталь одного назначения курьера. Чужая доставка (не его
   * courierId) и несуществующая — одинаково 404 (не раскрываем чужие данные).
   */
  async getCourierDelivery(tenantId: string, deliveryId: string, courierId: string): Promise<DeliveryDetailResponse> {
    return withTenantTx(tenantId, async (tx) => {
      const [row] = await tx
        .select()
        .from(deliveryOrders)
        .where(and(eq(deliveryOrders.id, deliveryId), eq(deliveryOrders.tenantId, tenantId), eq(deliveryOrders.courierId, courierId)))
        .limit(1);
      if (!row) throw new AppError(ErrorCode.NOT_FOUND, 'Доставка не найдена');
      const [courier] = row.courierId
        ? await tx.select({ name: couriers.name }).from(couriers).where(eq(couriers.id, row.courierId)).limit(1)
        : [];
      const enrichments = await fetchEnrichments(tx, tenantId, [row]);
      const base = toResponse(row, courier?.name ?? null, enrichments.get(row.orderId));
      const history: Array<{ status: string; at: string }> = [{ status: 'WAITING', at: row.createdAt.toISOString() }];
      if (row.assignedAt) history.push({ status: 'ASSIGNED', at: row.assignedAt.toISOString() });
      if (row.pickedUpAt) history.push({ status: 'PICKED_UP', at: row.pickedUpAt.toISOString() });
      if (row.status === 'DELIVERING' && row.pickedUpAt) history.push({ status: 'DELIVERING', at: row.pickedUpAt.toISOString() });
      if (row.deliveredAt) history.push({ status: 'DELIVERED', at: row.deliveredAt.toISOString() });
      return { ...base, history };
    });
  }

  /** R1.1a: заработок курьера за период по DELIVERED-доставкам (deliveredAt в периоде). */
  async getCourierEarnings(tenantId: string, courierId: string, from?: string, to?: string): Promise<CourierEarnings> {
    const period = earningsPeriod(from, to);
    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .select({ feeKopecks: deliveryOrders.feeKopecks })
        .from(deliveryOrders)
        .where(
          and(
            eq(deliveryOrders.tenantId, tenantId),
            eq(deliveryOrders.courierId, courierId),
            eq(deliveryOrders.status, 'DELIVERED'),
            sql`${deliveryOrders.deliveredAt} >= ${period.start}`,
            sql`${deliveryOrders.deliveredAt} < ${period.endExclusive}`,
          ),
        );
      return aggregateEarnings(rows.map((r) => r.feeKopecks), { from: period.from, to: period.to });
    });
  }

  /** Справочник курьеров точки (для админ-панели), с рейтингом. */
  async listCouriers(tenantId: string): Promise<CourierListItem[]> {
    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .select()
        .from(couriers)
        .where(and(eq(couriers.tenantId, tenantId), isNull(couriers.deletedAt)))
        .orderBy(desc(couriers.createdAt));
      const aggregates = await fetchRatingAggregates(tx, tenantId);
      return rows.map((c) => toCourierListItem(c, aggregates));
    });
  }

  /**
   * Ручная коррекция рейтинга курьера владельцем.
   * value = сотые 0–500; null — сбросить коррекцию (рейтинг снова авто по оценкам).
   */
  async setCourierRatingOverride(tenantId: string, courierId: string, value: number | null): Promise<CourierListItem> {
    return withTenantTx(tenantId, async (tx) => {
      const [courier] = await tx
        .select()
        .from(couriers)
        .where(and(eq(couriers.id, courierId), eq(couriers.tenantId, tenantId), isNull(couriers.deletedAt)))
        .limit(1);
      if (!courier) throw new AppError(ErrorCode.NOT_FOUND, 'Курьер не найден');

      await tx.update(couriers).set({ ratingOverrideHundredths: value }).where(eq(couriers.id, courierId));

      const aggregates = await fetchRatingAggregates(tx, tenantId);
      const updated = { ...courier, ratingOverrideHundredths: value };
      return toCourierListItem(updated, aggregates);
    });
  }

  /** Оценка заказа клиентом (витрина): публичный POST по доставленному заказу. */
  async rateOrder(tenantId: string, orderId: string, stars: number, customerPhone?: string | undefined): Promise<{ orderId: string; deliveryId: string; stars: number }> {
    return withTenantTx(tenantId, async (tx) => {
      const [order] = await tx.select({ id: orders.id, customerId: orders.customerId }).from(orders).where(eq(orders.id, orderId)).limit(1);
      if (!order) throw new AppError(ErrorCode.NOT_FOUND, 'Заказ не найден');

      const [delivery] = await tx.select({ id: deliveryOrders.id, status: deliveryOrders.status }).from(deliveryOrders).where(eq(deliveryOrders.orderId, orderId)).limit(1);
      if (!delivery) throw new AppError(ErrorCode.VALIDATION_ERROR, 'Заказ не является доставкой');
      if (delivery.status !== 'DELIVERED') {
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'Заказ ещё не доставлен — оценка недоступна');
      }

      // Сверка телефона: если у заказа есть клиент с телефоном — он обязателен и должен совпадать.
      if (order.customerId) {
        const [customer] = await tx.select({ phone: customers.phone }).from(customers).where(eq(customers.id, order.customerId)).limit(1);
        if (customer) {
          if (!customerPhone) throw new AppError(ErrorCode.FORBIDDEN, 'Укажите телефон заказа для оценки');
          if (customerPhone.replace(/\s+/g, '') !== customer.phone.replace(/\s+/g, '')) {
            throw new AppError(ErrorCode.FORBIDDEN, 'Телефон не совпадает с телефоном заказа');
          }
        }
      }

      const existing = await tx.select({ id: courierRatings.id }).from(courierRatings).where(eq(courierRatings.deliveryId, delivery.id)).limit(1);
      if (existing.length > 0) throw new AppError(ErrorCode.CONFLICT, 'Оценка этого заказа уже оставлена');

      await tx.insert(courierRatings).values({ tenantId, deliveryId: delivery.id, stars, customerPhone: customerPhone ?? null });
      return { orderId, deliveryId: delivery.id, stars };
    });
  }

  /** Уже оставленная оценка заказа (null — не оценён). */
  async getOrderRating(tenantId: string, orderId: string): Promise<{ stars: number | null }> {
    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .select({ stars: courierRatings.stars })
        .from(courierRatings)
        .innerJoin(deliveryOrders, eq(courierRatings.deliveryId, deliveryOrders.id))
        .where(and(eq(courierRatings.tenantId, tenantId), eq(deliveryOrders.orderId, orderId)))
        .limit(1);
      return { stars: rows[0]?.stars ?? null };
    });
  }

  /**
   * Атомарный accept: UPDATE ... WHERE courier_id IS NULL AND status='WAITING'.
   * Гонка двух курьеров разрешима только одному (остальной — 409).
   */
  async acceptDelivery(tenantId: string, deliveryId: string, courierId: string): Promise<DeliveryResponse> {
    return withTenantTx(tenantId, async (tx) => {
      const [courier] = await tx
        .select({ id: couriers.id, name: couriers.name, status: couriers.status })
        .from(couriers)
        .where(and(eq(couriers.id, courierId), eq(couriers.tenantId, tenantId), isNull(couriers.deletedAt)))
        .limit(1);
      if (!courier) throw new AppError(ErrorCode.NOT_FOUND, 'Курьер не найден');
      if (courier.status === 'OFFLINE') {
        throw new AppError(ErrorCode.FORBIDDEN, 'Курьер офлайн');
      }

      const taken = await tx
        .update(deliveryOrders)
        .set({ courierId, status: 'ASSIGNED', assignedAt: new Date() })
        .where(
          and(
            eq(deliveryOrders.id, deliveryId),
            eq(deliveryOrders.tenantId, tenantId),
            isNull(deliveryOrders.courierId),
            eq(deliveryOrders.status, 'WAITING'),
          ),
        )
        .returning();
      if (taken.length === 0) {
        throw new AppError(ErrorCode.CONFLICT, 'Заказ доставки уже занят другим курьером');
      }

      await tx.update(couriers).set({ status: 'DELIVERING', currentOrderId: deliveryId }).where(eq(couriers.id, courierId));

      await writeOutboxEvent(tx, {
        eventType: 'delivery.assigned',
        aggregateType: 'delivery',
        aggregateId: deliveryId,
        tenantId,
        payload: { v: 1, deliveryId, orderId: taken[0]!.orderId, courierId },
      });

      const enrichments = await fetchEnrichments(tx, tenantId, [taken[0]!]);
      return toResponse(taken[0]!, courier.name, enrichments.get(taken[0]!.orderId));
    });
  }

  /** Назначение курьера менеджером (ASSIGNED вручную). */
  async assignCourier(tenantId: string, deliveryId: string, courierId: string): Promise<DeliveryResponse> {
    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .update(deliveryOrders)
        .set({ courierId, status: 'ASSIGNED', assignedAt: new Date() })
        .where(and(eq(deliveryOrders.id, deliveryId), eq(deliveryOrders.tenantId, tenantId), eq(deliveryOrders.status, 'WAITING')))
        .returning();
      if (rows.length === 0) throw new AppError(ErrorCode.CONFLICT, 'Доставка недоступна для назначения');

      const [courier] = await tx.select({ name: couriers.name }).from(couriers).where(eq(couriers.id, courierId)).limit(1);
      await writeOutboxEvent(tx, {
        eventType: 'delivery.assigned',
        aggregateType: 'delivery',
        aggregateId: deliveryId,
        tenantId,
        payload: { v: 1, deliveryId, orderId: rows[0]!.orderId, courierId },
      });
      const enrichments = await fetchEnrichments(tx, tenantId, [rows[0]!]);
      return toResponse(rows[0]!, courier?.name ?? null, enrichments.get(rows[0]!.orderId));
    });
  }

  /**
   * Статус доставки: PICKED_UP → DELIVERING → DELIVERED.
   * DELIVERING/DELIVERED синхронизируют статус заказа (та же транзакция).
   * S8: actor с ролью COURIER — только назначение, привязанное к его
   * курьерскому профилю (couriers.userId); чужая доставка → 403.
   */
  async updateDeliveryStatus(
    tenantId: string,
    deliveryId: string,
    to: 'PICKED_UP' | 'DELIVERING' | 'DELIVERED',
    actor?: { role: string; userId: string },
  ): Promise<DeliveryResponse> {
    return withTenantTx(tenantId, async (tx) => {
      const locked = await tx
        .select()
        .from(deliveryOrders)
        .where(and(eq(deliveryOrders.id, deliveryId), eq(deliveryOrders.tenantId, tenantId)))
        .for('update')
        .limit(1);
      const delivery = locked[0];
      if (!delivery) throw new AppError(ErrorCode.NOT_FOUND, 'Доставка не найдена');

      // S8: курьер — только своё назначение (проверка до переходов статуса).
      if (actor?.role === 'COURIER') {
        const [profile] = await tx
          .select({ id: couriers.id })
          .from(couriers)
          .where(and(eq(couriers.userId, actor.userId), eq(couriers.tenantId, tenantId), isNull(couriers.deletedAt)))
          .limit(1);
        if (!profile || profile.id !== delivery.courierId) {
          throw new AppError(ErrorCode.FORBIDDEN, 'Доставка назначена другому курьеру');
        }
      }

      const allowed = DELIVERY_TRANSITIONS[delivery.status] ?? [];
      if (!allowed.includes(to)) {
        throw new AppError(ErrorCode.ORDER_INVALID_TRANSITION, `Недопустимый переход доставки: ${delivery.status} → ${to}`);
      }

      const patch: Record<string, unknown> = { status: to };
      if (to === 'PICKED_UP') patch.pickedUpAt = new Date();
      if (to === 'DELIVERED') {
        patch.deliveredAt = new Date();
        if (delivery.createdAt) {
          patch.actualMinutes = Math.round((Date.now() - delivery.createdAt.getTime()) / 60_000);
        }
      }

      const [updated] = await tx.update(deliveryOrders).set(patch).where(eq(deliveryOrders.id, delivery.id)).returning();

      // Курьер освобождается после доставки.
      if (to === 'DELIVERED' && delivery.courierId) {
        await tx
          .update(couriers)
          .set({ status: 'AVAILABLE', currentOrderId: null })
          .where(eq(couriers.id, delivery.courierId));
      }

      // Синхронизация статуса заказа.
      if (to === 'DELIVERING' || to === 'DELIVERED') {
        const orderRows = await tx
          .select()
          .from(orders)
          .where(eq(orders.id, delivery.orderId))
          .for('update')
          .limit(1);
        const order = orderRows[0];
        if (order) {
          const target = to === 'DELIVERING' ? 'DELIVERING' : 'COMPLETED';
          // Best-effort синхронизация: если заказ ещё в кухонном потоке
          // (CREATED/CONFIRMED/COOKING), переход к DELIVERING/COMPLETED невалиден —
          // доставка идёт независимо, заказ не блокируем и не роняем мутацию (409).
          if (ORDER_TRANSITIONS[order.status].includes(target)) {
            const orderPatch: Record<string, unknown> = {
              status: target,
              version: order.version + 1,
              updatedAt: new Date(),
            };
            const tsField = timestampFieldFor(target);
            if (tsField) orderPatch[tsField] = new Date();
            await tx.update(orders).set(orderPatch).where(eq(orders.id, order.id));

            await writeOutboxEvent(tx, {
              eventType: 'order.status_changed',
              aggregateType: 'order',
              aggregateId: order.id,
              tenantId,
              payload: { v: 1, orderId: order.id, orderNumber: order.orderNumber, from: order.status, to: target },
            });
          } else {
            this.logger.warn(
              `Синхронизация заказа пропущена: доставка ${delivery.id} → ${to}, ` +
                `заказ №${order.orderNumber} ${order.status} → ${target} (недопустимый переход)`,
            );
          }
        }
      }

      await writeOutboxEvent(tx, {
        eventType: 'delivery.status_changed',
        aggregateType: 'delivery',
        aggregateId: delivery.id,
        tenantId,
        payload: { v: 1, deliveryId: delivery.id, orderId: delivery.orderId, from: delivery.status, to },
      });

      const [courier] = delivery.courierId
        ? await tx.select({ name: couriers.name }).from(couriers).where(eq(couriers.id, delivery.courierId)).limit(1)
        : [];
      const enrichments = await fetchEnrichments(tx, tenantId, [updated!]);
      return toResponse(updated!, courier?.name ?? null, enrichments.get(updated!.orderId));
    });
  }

  /** Расчёт стоимости доставки для витрины: зона + расстояние + тариф. */
  async calculateFee(tenantId: string, point: GeoPoint): Promise<{ inZone: boolean; distanceMeters: number | null; fee: string | null; estimatedMinutes: number | null }> {
    return withTenantTx(tenantId, async (tx) => {
      const [settings] = await tx.select().from(tenantSettings).where(eq(tenantSettings.tenantId, tenantId)).limit(1);
      if (!settings) throw new AppError(ErrorCode.NOT_FOUND, 'Настройки точки не найдены');

      const inZone = isInsideDeliveryZone(point, settings.deliveryZone);
      if (!inZone) {
        return { inZone: false, distanceMeters: null, fee: null, estimatedMinutes: null };
      }

      // Расстояние — от centroid зоны (упрощение старта курьера).
      const centroid = centroidOf(settings.deliveryZone);
      const distance = centroid ? roundMeters(distanceMeters(point, centroid)) : null;
      // T09: та же целочисленная формула, что в pricing.service — витринный
      // quote и фактический charge не должны расходиться на floats.
      const fee =
        ceilDiv(settings.deliveryBaseFeeKopecks * 1000 + settings.deliveryPerKmKopecks * (distance ?? 0), 100000) * 100;
      return {
        inZone: true,
        distanceMeters: distance,
        fee: kopecksToRubbles(fee),
        estimatedMinutes: distance === null ? null : Math.round((distance / 1000) * 2) + 5,
      };
    });
  }

  /**
   * R1.1c: курьер публикует свою позицию; only владелец назначения и активный
   * статус. upsert последней точки + realtime-событие в комнату order:{orderId}.
   * Рассылка — после коммита транзакции (не держим сокет внутри tx).
   */
  async updateCourierLocation(
    tenantId: string,
    deliveryId: string,
    courierId: string,
    point: { lat: number; lon: number },
  ): Promise<CourierLocationResponse> {
    if (!isValidCoordinate(point.lat, point.lon)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Некорректные координаты');
    }
    const saved = await withTenantTx(tenantId, async (tx) => {
      const [row] = await tx
        .select({
          id: deliveryOrders.id,
          orderId: deliveryOrders.orderId,
          status: deliveryOrders.status,
          courierId: deliveryOrders.courierId,
        })
        .from(deliveryOrders)
        .where(and(eq(deliveryOrders.id, deliveryId), eq(deliveryOrders.tenantId, tenantId)))
        .limit(1);
      if (!row) throw new AppError(ErrorCode.NOT_FOUND, 'Назначение не найдено');
      assertCanTrack({ status: row.status, courierId: row.courierId, callerCourierId: courierId });

      const recordedAt = new Date().toISOString();
      return { orderId: row.orderId, lat: point.lat, lon: point.lon, recordedAt };
    });

    await saveCourierLocation(tenantId, deliveryId, saved);
    this.clientGateway.emitToOrder(saved.orderId, 'delivery:location', {
      deliveryId,
      ...saved,
    });
    return saved;
  }

  /**
   * R1.1c: последняя позиция курьера для клиента (первичная отрисовка карты).
   * Доступ — тот же proof, что и у realtime-подписки /client (guest token).
   */
  async getCourierLocation(tenantId: string, orderId: string, token: string | null): Promise<CourierLocationResponse | null> {
    if (!token || !(await this.orderAccess.verifyOrderAccess(tenantId, orderId, { orderToken: token }))) {
      throw new AppError(ErrorCode.NOT_FOUND, 'Заказ не найден');
    }
    const [row] = await withTenantTx(tenantId, async (tx) =>
      tx
        .select({ id: deliveryOrders.id })
        .from(deliveryOrders)
        .where(and(eq(deliveryOrders.orderId, orderId), eq(deliveryOrders.tenantId, tenantId)))
        .limit(1),
    );
    return row ? readCourierLocation(tenantId, row.id) : null;
  }
}

function centroidOf(zone: unknown): GeoPoint | null {
  if (!zone || typeof zone !== 'object') return null;
  const coords = (zone as { coordinates?: unknown }).coordinates;
  if (!Array.isArray(coords) || !Array.isArray(coords[0])) return null;
  const ring = coords[0] as number[][];
  if (ring.length === 0) return null;
  let lat = 0;
  let lon = 0;
  for (const p of ring) {
    lon += p[0] ?? 0;
    lat += p[1] ?? 0;
  }
  return { lat: lat / ring.length, lon: lon / ring.length };
}

function toResponse(
  row: typeof deliveryOrders.$inferSelect,
  courierName: string | null,
  enr?: { customerName: string | null; customerPhone: string | null; amountKopecks: number | null },
): DeliveryResponse {
  const fee = kopecksToRubbles(row.feeKopecks);
  const coords = extractCoords(row.deliveryAddress);
  return {
    deliveryId: row.id,
    id: row.id,
    orderId: row.orderId,
    status: row.status,
    courierId: row.courierId,
    courierName,
    customerName: enr?.customerName ?? null,
    customerPhone: enr?.customerPhone ?? null,
    distanceMeters: row.distanceMeters,
    estimatedMinutes: row.estimatedMinutes,
    actualMinutes: row.actualMinutes,
    fee,
    tariff: fee,
    amount: kopecksToRubbles(enr?.amountKopecks ?? 0),
    deliveryAddress: row.deliveryAddress,
    deliveryAddressText: coords.text,
    lat: coords.lat,
    lon: coords.lon,
    createdAt: row.createdAt.toISOString(),
    assignedAt: row.assignedAt?.toISOString() ?? null,
    pickedUpAt: row.pickedUpAt?.toISOString() ?? null,
    deliveredAt: row.deliveredAt?.toISOString() ?? null,
  };
}

/** Координаты/текст из deliveryAddress jsonb ({lat?, lon?, text?}). */
function extractCoords(address: unknown): { lat: number | null; lon: number | null; text: string | null } {
  if (!address || typeof address !== 'object') return { lat: null, lon: null, text: null };
  const rec = address as Record<string, unknown>;
  return {
    lat: typeof rec.lat === 'number' ? rec.lat : null,
    lon: typeof rec.lon === 'number' ? rec.lon : null,
    text: typeof rec.text === 'string' ? rec.text : null,
  };
}

interface DeliveryEnrichment {
  customerName: string | null;
  customerPhone: string | null;
  amountKopecks: number | null;
}

/** Пакетно: заказ (сумма, карточка клиента) для строк доставок. */
async function fetchEnrichments(
  tx: TenantTx,
  tenantId: string,
  rows: Array<typeof deliveryOrders.$inferSelect>,
): Promise<Map<string, DeliveryEnrichment>> {
  const result = new Map<string, DeliveryEnrichment>();
  if (rows.length === 0) return result;
  const orderRows = await tx
    .select({ id: orders.id, customerId: orders.customerId, totalKopecks: orders.totalKopecks })
    .from(orders)
    .where(and(eq(orders.tenantId, tenantId), inArray(orders.id, rows.map((r) => r.orderId))));
  const customerIds = [...new Set(orderRows.map((o) => o.customerId).filter((id): id is string => id !== null))];
  const customerMap = new Map<string, { name: string; phone: string }>();
  if (customerIds.length > 0) {
    const customerRows = await tx
      .select({ id: customers.id, name: customers.name, phone: customers.phone })
      .from(customers)
      .where(and(eq(customers.tenantId, tenantId), inArray(customers.id, customerIds)));
    for (const c of customerRows) customerMap.set(c.id, { name: c.name, phone: c.phone });
  }
  for (const order of orderRows) {
    const customer = order.customerId ? customerMap.get(order.customerId) : undefined;
    result.set(order.id, {
      customerName: customer?.name ?? null,
      customerPhone: customer?.phone ?? null,
      amountKopecks: order.totalKopecks,
    });
  }
  return result;
}

/** R1.1a: агрегат заработка из тарифов завершённых доставок (чистая функция). */
export function aggregateEarnings(feeKopecksList: readonly number[], period: { from: string; to: string }): CourierEarnings {
  const totalTariffKopecks = feeKopecksList.reduce((sum, v) => sum + v, 0);
  const totalTipsKopecks = 0; // чаевые — R3.6b; поле контракта уже есть.
  return {
    deliveriesCount: feeKopecksList.length,
    totalTariff: kopecksToRubbles(totalTariffKopecks),
    totalTips: kopecksToRubbles(totalTipsKopecks),
    total: kopecksToRubbles(totalTariffKopecks + totalTipsKopecks),
    period,
  };
}

/** Период earnings: ISO-даты из query или последние 30 дней (UTC); to включительно. */
export function earningsPeriod(
  from?: string,
  to?: string,
  now: Date = new Date(),
): { from: string; to: string; start: Date; endExclusive: Date } {
  const toStr = to ?? now.toISOString().slice(0, 10);
  const fromStr = from ?? new Date(Date.parse(`${toStr}T00:00:00Z`) - 29 * 86_400_000).toISOString().slice(0, 10);
  if (fromStr > toStr) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'from не может быть позже to');
  }
  return {
    from: fromStr,
    to: toStr,
    start: new Date(`${fromStr}T00:00:00Z`),
    endExclusive: new Date(Date.parse(`${toStr}T00:00:00Z`) + 86_400_000),
  };
}