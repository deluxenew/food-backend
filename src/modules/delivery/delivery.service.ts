import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, avg, count, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { withTenantTx, type TenantTx } from '../../database/with-tenant-tx';
import { deliveryOrders } from '../../database/schema/tenant/delivery-orders';
import { saveCourierLocation, readCourierLocation } from '../../common/redis/courier-location-cache';
import {
  clearGeoAlertMarker,
  courierGeoAgeSeconds,
  isPresenceFresh,
  saveCourierGeoLast,
  saveCourierPresence,
} from '../../common/redis/courier-presence-cache';
import { couriers } from '../../database/schema/tenant/couriers';
import { courierSanctions } from '../../database/schema/tenant/courier-sanctions';
import { courierRatings } from '../../database/schema/tenant/courier-ratings';
import { customers } from '../../database/schema/tenant/customers';
import { orders } from '../../database/schema/tenant/orders';
import { tenantSettings } from '../../database/schema/tenant/tenant-settings';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { ceilDiv, kopecksToRubbles } from '../../common/money/money';
import { distanceMeters, roundMeters, type GeoPoint } from '../../common/geo/haversine';
import { isInsideDeliveryZone } from '../../common/geo/zone';
import { validateWorkZone, type WorkZoneJson } from '../../common/geo/work-zone';
import { configuration } from '../../config/configuration';
import { writeOutboxEvent } from '../outbox/outbox.service';
import { ORDER_TRANSITIONS, timestampFieldFor } from '../orders/order-state-machine';
import { assertCanTrack, isValidCoordinate } from './courier-location';
import { ClientGateway } from '../realtime/client.gateway';
import { OrderAccessService } from '../realtime/order-access.service';
import { PasswordService } from '../auth/password.service';
import { TokensService, type AuthUser, type TokenMeta } from '../auth/tokens.service';
import { UsersRepository, type UserRow } from '../auth/users.repository';
import { TenantsService } from '../tenants/tenants.service';
import type {
  CourierRegisterDto,
  CourierReadyDto,
} from './dto/courier-onboarding.dto';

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
  /** K1: public.users.id (саморегистрация курьера). */
  userId: string | null;
  name: string;
  phone: string;
  status: string;
  currentOrderId: string | null;
  ratingHundredths: number | null;
  ratingCount: number;
  ratingOverrideHundredths: number | null;
  // --- K1: допуск/зона/готовность ---
  approval: string;
  transportType: string;
  workReady: boolean;
  workZone: unknown;
  zoneUpdatedAt: string | null;
  agreementVersion: string | null;
  agreedAt: string | null;
  approvedAt: string | null;
  blockedReason: string | null;
}

/** K1: профиль курьера (GET /courier/profile) + сводная статистика. */
export interface CourierProfileResponse {
  id: string;
  userId: string | null;
  name: string;
  phone: string;
  status: string;
  approval: string;
  transportType: string;
  workReady: boolean;
  workZone: unknown;
  zoneUpdatedAt: string | null;
  agreementVersion: string | null;
  agreedAt: string | null;
  approvedAt: string | null;
  blockedReason: string | null;
  /** K2: geo-presence свежий (возраст ≤ GEO_FRESHNESS_SECONDS); false — нет записи/протух. */
  geoFresh: boolean;
  stats: {
    assignedTotal: number;
    deliveredTotal: number;
    ratingHundredths: number | null;
    activeDeliveryId: string | null;
  };
}

/** K1: ответ публичной регистрации курьера (пара токенов + user + профиль). */
export interface CourierRegisterResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  user: {
    id: string;
    email: string | null;
    phone: string | null;
    name: string;
    role: string;
    tenantId: string | null;
    tenantSlug: string | null;
    hasPassword: boolean;
    avatarUrl: string | null;
  };
  courier: CourierProfileResponse;
}

/** Допустимые решения владельца по курьеру. */
export type CourierDecisionAction = 'approve' | 'reject' | 'block' | 'unblock';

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
    userId: row.userId,
    name: row.name,
    phone: row.phone,
    status: row.status,
    currentOrderId: row.currentOrderId,
    ratingHundredths: row.ratingOverrideHundredths ?? autoHundredths,
    ratingCount: agg?.count ?? 0,
    ratingOverrideHundredths: row.ratingOverrideHundredths,
    approval: row.approval,
    transportType: row.transportType,
    workReady: row.workReady,
    workZone: row.workZone,
    zoneUpdatedAt: row.zoneUpdatedAt ? row.zoneUpdatedAt.toISOString() : null,
    agreementVersion: row.agreementVersion,
    agreedAt: row.agreedAt ? row.agreedAt.toISOString() : null,
    approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
    blockedReason: row.blockedReason,
  };
}

@Injectable()
export class DeliveryService {
  private readonly logger = new Logger(DeliveryService.name);

  constructor(
    @Inject(ClientGateway) private readonly clientGateway: ClientGateway,
    @Inject(OrderAccessService) private readonly orderAccess: OrderAccessService,
    private readonly password: PasswordService,
    private readonly tokens: TokensService,
    private readonly users: UsersRepository,
    private readonly tenants: TenantsService,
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

  /** Справочник курьеров точки (для админ-панели), с рейтингом и K1-фильтром допуска. */
  async listCouriers(
    tenantId: string,
    filter?: { approval?: 'PENDING' | 'APPROVED' | 'REJECTED' | 'BLOCKED' },
  ): Promise<CourierListItem[]> {
    return withTenantTx(tenantId, async (tx) => {
      const conditions = [eq(couriers.tenantId, tenantId), isNull(couriers.deletedAt)];
      if (filter?.approval) {
        conditions.push(eq(couriers.approval, filter.approval));
      }
      const rows = await tx
        .select()
        .from(couriers)
        .where(and(...conditions))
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

  // ===================== K1: регистрация, допуск, зона, готовность =====================

  /** Нормализация телефона курьера (та же регулярка, что в AuthService). */
  private normalizePhone(phone: string): string {
    return phone.replace(/[\s()-]/g, '');
  }

  /**
   * Публичная саморегистрация курьера (POST /courier/register): создаёт
   * public.users (COURIER) + tenant-профиль couriers(PENDING) и выдаёт пару
   * токенов. Tenant: явный slug (?tenant=) приоритетен, иначе — tenant из
   * middleware (X-Tenant-Slug/поддомен).
   */
  async registerCourier(
    dto: CourierRegisterDto,
    meta: TokenMeta,
    resolution: { slug?: string; contextTenantId?: string; contextTenantStatus?: string },
  ): Promise<CourierRegisterResponse> {
    let tenant: { id: string; slug: string; status: string };
    if (resolution.slug) {
      tenant = await this.tenants.getActiveBySlug(resolution.slug);
    } else {
      if (!resolution.contextTenantId) {
        throw new AppError(ErrorCode.TENANT_NOT_FOUND, 'Не указана точка: нужен заголовок X-Tenant-Slug или ?tenant=slug');
      }
      if (resolution.contextTenantStatus && resolution.contextTenantStatus !== 'ACTIVE') {
        throw new AppError(ErrorCode.TENANT_SUSPENDED, 'Тенант приостановлен или недоступен');
      }
      tenant = await this.tenants.getById(resolution.contextTenantId);
    }

    const email = dto.email.trim().toLowerCase();
    const phone = this.normalizePhone(dto.phone);

    // Email/телефон глобально уникальны (public.users) — проверяем до создания.
    if (await this.users.findByEmail(email)) {
      throw new AppError(ErrorCode.CONFLICT, 'Email уже зарегистрирован');
    }
    if (await this.users.findByPhone(phone)) {
      throw new AppError(ErrorCode.CONFLICT, 'Телефон уже зарегистрирован');
    }

    const user: UserRow = await this.users.create({
      email,
      phone,
      passwordHash: await this.password.hash(dto.password),
      name: dto.name,
      role: 'COURIER',
      tenantId: tenant.id,
    });

    await withTenantTx(tenant.id, async (tx) => {
      await tx.insert(couriers).values({
        tenantId: tenant.id,
        userId: user.id,
        name: dto.name,
        phone,
        status: 'OFFLINE',
        approval: 'PENDING',
        workReady: false,
        transportType: dto.transportType,
        agreementVersion: dto.agreementVersion,
        agreedAt: new Date(),
      });
    });

    const authUser: AuthUser = {
      id: user.id,
      role: user.role,
      tenantId: user.tenantId,
      email: user.email,
      name: user.name,
      passwordHash: user.passwordHash,
    };
    const pair = await this.tokens.issuePair(authUser, meta);
    const courier = await this.getCourierProfile(tenant.id, user.id);

    return {
      ...pair,
      user: {
        id: user.id,
        email: user.email,
        phone: user.phone,
        name: user.name,
        role: user.role,
        tenantId: user.tenantId,
        tenantSlug: tenant.slug,
        hasPassword: true,
        avatarUrl: user.avatarUrl,
      },
      courier,
    };
  }

  /**
   * Профиль курьера (GET /courier/profile): допуск, зона, готовность, оферта,
   * K2 geoFresh (свежесть presence) и сводная статистика (назначения/доставки/
   * рейтинг/активная доставка).
   */
  async getCourierProfile(tenantId: string, userId: string): Promise<CourierProfileResponse> {
    const profile = await withTenantTx(tenantId, async (tx) => {
      const row = await findCourierByUser(tx, tenantId, userId);

      const assignedRows = await tx
        .select({ c: count(deliveryOrders.id) })
        .from(deliveryOrders)
        .where(eq(deliveryOrders.courierId, row.id));
      const deliveredRows = await tx
        .select({ c: count(deliveryOrders.id) })
        .from(deliveryOrders)
        .where(and(eq(deliveryOrders.courierId, row.id), eq(deliveryOrders.status, 'DELIVERED')));
      const activeRows = await tx
        .select({ id: deliveryOrders.id })
        .from(deliveryOrders)
        .where(
          and(
            eq(deliveryOrders.courierId, row.id),
            inArray(deliveryOrders.status, ACTIVE_COURIER_DELIVERY_STATUSES),
          ),
        )
        .orderBy(desc(deliveryOrders.createdAt))
        .limit(1);

      const ratingRows = await tx
        .select({ avgStars: avg(courierRatings.stars) })
        .from(courierRatings)
        .innerJoin(deliveryOrders, eq(courierRatings.deliveryId, deliveryOrders.id))
        .where(and(eq(courierRatings.tenantId, tenantId), eq(deliveryOrders.courierId, row.id)));
      const avgStarsRaw = ratingRows[0]?.avgStars ?? null;
      const autoHundredths = avgStarsRaw != null ? Math.round(Number(avgStarsRaw) * 100) : null;

      return {
        id: row.id,
        userId: row.userId,
        name: row.name,
        phone: row.phone,
        status: row.status,
        approval: row.approval,
        transportType: row.transportType,
        workReady: row.workReady,
        workZone: row.workZone,
        zoneUpdatedAt: row.zoneUpdatedAt ? row.zoneUpdatedAt.toISOString() : null,
        agreementVersion: row.agreementVersion,
        agreedAt: row.agreedAt ? row.agreedAt.toISOString() : null,
        approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
        blockedReason: row.blockedReason,
        stats: {
          assignedTotal: Number(assignedRows[0]?.c ?? 0),
          deliveredTotal: Number(deliveredRows[0]?.c ?? 0),
          ratingHundredths: row.ratingOverrideHundredths ?? autoHundredths,
          activeDeliveryId: activeRows[0]?.id ?? null,
        },
      };
    });

    // K2: свежесть geo-presence (Redis — вне транзакции): возраст последней
    // известной точки ≤ GEO_FRESHNESS_SECONDS (иначе false: протухло/нет записей).
    const geoAgeSeconds = await courierGeoAgeSeconds(tenantId, profile.id);
    return { ...profile, geoFresh: isPresenceFresh(geoAgeSeconds, configuration().GEO_FRESHNESS_SECONDS) };
  }

  /**
   * Сохранение рабочей зоны (PUT /courier/zone): полная гео-валидация
   * (см. work-zone.ts) против зоны доставки и города тенанта. Смена зоны
   * запрещена при активной доставке курьера (409).
   */
  async updateCourierZone(
    tenantId: string,
    userId: string,
    zone: WorkZoneJson,
  ): Promise<{ workZone: unknown; zoneUpdatedAt: string }> {
    return withTenantTx(tenantId, async (tx) => {
      const courier = await findCourierByUser(tx, tenantId, userId);

      const [settings] = await tx
        .select()
        .from(tenantSettings)
        .where(eq(tenantSettings.tenantId, tenantId))
        .limit(1);

      const env = configuration();
      const validation = validateWorkZone(zone, {
        maxVertices: env.ZONE_MAX_VERTICES,
        maxAreaKm2: env.ZONE_MAX_AREA_KM2,
        deliveryZone: settings?.deliveryZone,
        cityArea: settings?.cityArea,
        requireDeliveryZone: true,
      });
      if (!validation.ok) {
        throw new AppError(
          ErrorCode.WORK_ZONE_INVALID,
          'Рабочая зона не прошла географическую проверку',
          { code: validation.code, issues: validation.issues },
        );
      }

      const [active] = await tx
        .select({ id: deliveryOrders.id })
        .from(deliveryOrders)
        .where(
          and(
            eq(deliveryOrders.courierId, courier.id),
            inArray(deliveryOrders.status, ACTIVE_COURIER_DELIVERY_STATUSES),
          ),
        )
        .limit(1);
      if (active) {
        throw new AppError(
          ErrorCode.COURIER_ACTIVE_DELIVERY,
          'Нельзя менять рабочую зону во время активной доставки',
          { activeDeliveryId: active.id },
        );
      }

      const now = new Date();
      const [updated] = await tx
        .update(couriers)
        .set({ workZone: zone, zoneUpdatedAt: now })
        .where(eq(couriers.id, courier.id))
        .returning({ workZone: couriers.workZone, zoneUpdatedAt: couriers.zoneUpdatedAt });

      return {
        workZone: updated!.workZone,
        zoneUpdatedAt: updated!.zoneUpdatedAt ? updated!.zoneUpdatedAt.toISOString() : now.toISOString(),
      };
    });
  }

  /**
   * Переключатель готовности (POST /courier/ready). K1 — персистентный флаг
   * work_ready; K2 — при ready=true с валидными координатами создаётся
   * geo-presence-запись (Redis, TTL 120 с) + маркер «последняя известная точка»
   * и снимается NX-маркер алерта «связь потеряна». Координаты опциональны:
   * готовность без них разрешена (K1-контракт); невалидная пара → 422.
   * Выключение (ready=false) разрешено всегда; presence НЕ удаляется — TTL
   * истечёт сам, назначение (currentOrderId) не снимается (решение K3).
   */
  async setCourierReady(
    tenantId: string,
    userId: string,
    dto: CourierReadyDto,
  ): Promise<{ workReady: boolean }> {
    // K2: presence-точка — только при ready=true и полной валидной паре координат.
    const hasCoords = dto.lat !== undefined || dto.lon !== undefined;
    if (dto.ready && hasCoords && (dto.lat === undefined || dto.lon === undefined || !isValidCoordinate(dto.lat, dto.lon))) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Невалидные координаты presence', { lat: dto.lat, lon: dto.lon });
    }
    const point = dto.ready && hasCoords ? { lat: dto.lat!, lon: dto.lon! } : null;

    const result = await withTenantTx(tenantId, async (tx) => {
      const courier = await findCourierByUser(tx, tenantId, userId);

      if (dto.ready) {
        if (courier.approval !== 'APPROVED') {
          throw new AppError(
            ErrorCode.COURIER_NOT_APPROVED,
            'Курьер ещё не допущен владельцем: готовность недоступна',
            { approval: courier.approval },
          );
        }
        if (!courier.workZone) {
          throw new AppError(
            ErrorCode.WORK_ZONE_REQUIRED,
            'Сначала сохраните рабочую зону (PUT /courier/zone)',
          );
        }
      }

      const [updated] = await tx
        .update(couriers)
        .set({ workReady: dto.ready })
        .where(eq(couriers.id, courier.id))
        .returning({ workReady: couriers.workReady });
      return { workReady: updated!.workReady, courierId: courier.id };
    });

    // K2: presence — Redis вне транзакции (не-персистентно, TTL 120 с).
    if (point) {
      const recordedAt = new Date().toISOString();
      await saveCourierPresence(tenantId, result.courierId, { ...point, recordedAt });
      await saveCourierGeoLast(tenantId, result.courierId, recordedAt);
      await clearGeoAlertMarker(tenantId, result.courierId);
    }

    return { workReady: result.workReady };
  }

  /**
   * Решение владельца/менеджера по курьеру (approve/reject/block/unblock).
   * Все изменения couriers + courier_sanctions атомарны (одна tenant-транзакция).
   * Возвращает обновлённый элемент справочника (тот же формат, что в list).
   */
  async decideCourier(
    tenantId: string,
    courierId: string,
    action: CourierDecisionAction,
    actorUserId: string,
    reason?: string,
  ): Promise<CourierListItem> {
    return withTenantTx(tenantId, async (tx) => {
      const [courier] = await tx
        .select()
        .from(couriers)
        .where(and(eq(couriers.id, courierId), eq(couriers.tenantId, tenantId), isNull(couriers.deletedAt)))
        .limit(1);
      if (!courier) throw new AppError(ErrorCode.NOT_FOUND, 'Курьер не найден');

      const now = new Date();
      const patch: Record<string, unknown> = {};

      if (action === 'approve') {
        if (courier.approval === 'BLOCKED') {
          throw new AppError(ErrorCode.CONFLICT, 'Курьер заблокирован: сначала выполните разблокировку');
        }
        if (courier.approval === 'APPROVED') {
          throw new AppError(ErrorCode.CONFLICT, 'Курьер уже допущен');
        }
        patch.approval = 'APPROVED';
        patch.approvedBy = actorUserId;
        patch.approvedAt = now;
        patch.blockedReason = null;
      } else if (action === 'reject') {
        if (courier.approval !== 'PENDING') {
          throw new AppError(ErrorCode.CONFLICT, 'Отклонить можно только заявку в статусе PENDING');
        }
        patch.approval = 'REJECTED';
        // Поле blocked_reason переиспользуется как последняя причина решения
        // (отказ или блокировка); approve/unblock сбрасывают его в null.
        patch.blockedReason = reason ?? null;
      } else if (action === 'block') {
        if (courier.approval === 'BLOCKED') {
          throw new AppError(ErrorCode.CONFLICT, 'Курьер уже заблокирован');
        }
        patch.approval = 'BLOCKED';
        patch.blockedReason = reason ?? null;
      } else {
        if (courier.approval !== 'BLOCKED') {
          throw new AppError(ErrorCode.CONFLICT, 'Разблокировать можно только заблокированного курьера');
        }
        patch.approval = 'APPROVED';
        patch.blockedReason = null;
      }

      const [updated] = await tx.update(couriers).set(patch).where(eq(couriers.id, courierId)).returning();

      if (action === 'block') {
        await tx.insert(courierSanctions).values({
          tenantId,
          courierId,
          code: 'MANUAL_BLOCK',
          reason: reason ?? '',
        });
      }
      if (action === 'unblock') {
        // Закрываем все открытые санкции курьера (журнал сохраняется).
        await tx
          .update(courierSanctions)
          .set({ resolvedAt: now, resolvedBy: actorUserId })
          .where(and(eq(courierSanctions.courierId, courierId), isNull(courierSanctions.resolvedAt)));
      }

      const aggregates = await fetchRatingAggregates(tx, tenantId);
      return toCourierListItem(updated!, aggregates);
    });
  }
}

/** Статусы активной доставки курьера (зона/готовность их учитывают). */
const ACTIVE_COURIER_DELIVERY_STATUSES = ['ASSIGNED', 'PICKED_UP', 'DELIVERING'] as const;

/** Полная строка курьера по tenant + public.users.id внутри транзакции. */
async function findCourierByUser(tx: TenantTx, tenantId: string, userId: string) {
  const [row] = await tx
    .select()
    .from(couriers)
    .where(and(eq(couriers.tenantId, tenantId), eq(couriers.userId, userId), isNull(couriers.deletedAt)))
    .limit(1);
  if (!row) {
    throw new AppError(ErrorCode.NOT_FOUND, 'Профиль курьера не зарегистрирован в точке');
  }
  return row;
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