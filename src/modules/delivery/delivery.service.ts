import { Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { deliveryOrders } from '../../database/schema/tenant/delivery-orders';
import { couriers } from '../../database/schema/tenant/couriers';
import { orders } from '../../database/schema/tenant/orders';
import { tenantSettings } from '../../database/schema/tenant/tenant-settings';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { kopecksToRubbles, roundUpToRubbles } from '../../common/money/money';
import { distanceMeters, roundMeters, type GeoPoint } from '../../common/geo/haversine';
import { isInsideDeliveryZone } from '../../common/geo/zone';
import { writeOutboxEvent } from '../outbox/outbox.service';
import { ORDER_TRANSITIONS, timestampFieldFor } from '../orders/order-state-machine';

export interface DeliveryResponse {
  id: string;
  orderId: string;
  status: string;
  courierId: string | null;
  courierName: string | null;
  distanceMeters: number | null;
  estimatedMinutes: number | null;
  actualMinutes: number | null;
  fee: string;
  deliveryAddress: unknown;
  assignedAt: string | null;
  pickedUpAt: string | null;
  deliveredAt: string | null;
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

@Injectable()
export class DeliveryService {
  private readonly logger = new Logger(DeliveryService.name);

  /** Задания доставки (WAITING/ASSIGNED/DELIVERING) — для курьеров и планшета. */
  async listDeliveries(tenantId: string, filter?: { courierId?: string }): Promise<DeliveryResponse[]> {
    return withTenantTx(tenantId, async (tx) => {
      const conditions = [eq(deliveryOrders.tenantId, tenantId)];
      if (filter?.courierId) conditions.push(eq(deliveryOrders.courierId, filter.courierId));
      else conditions.push(sql`${deliveryOrders.status} IN ('WAITING', 'ASSIGNED', 'DELIVERING')`);

      const rows = await tx
        .select()
        .from(deliveryOrders)
        .where(and(...conditions))
        .orderBy(desc(deliveryOrders.createdAt))
        .limit(100);

      const courierRows = await tx.select().from(couriers).where(eq(couriers.tenantId, tenantId));
      const courierMap = new Map(courierRows.map((c) => [c.id, c]));

      return rows.map((row) => ({
        id: row.id,
        orderId: row.orderId,
        status: row.status,
        courierId: row.courierId,
        courierName: row.courierId ? (courierMap.get(row.courierId)?.name ?? null) : null,
        distanceMeters: row.distanceMeters,
        estimatedMinutes: row.estimatedMinutes,
        actualMinutes: row.actualMinutes,
        fee: kopecksToRubbles(row.feeKopecks),
        deliveryAddress: row.deliveryAddress,
        assignedAt: row.assignedAt?.toISOString() ?? null,
        pickedUpAt: row.pickedUpAt?.toISOString() ?? null,
        deliveredAt: row.deliveredAt?.toISOString() ?? null,
      }));
    });
  }

  /** Справочник курьеров точки (для админ-панели). */
  async listCouriers(tenantId: string): Promise<Array<{ id: string; name: string; phone: string; status: string; currentOrderId: string | null }>> {
    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .select()
        .from(couriers)
        .where(and(eq(couriers.tenantId, tenantId), isNull(couriers.deletedAt)))
        .orderBy(desc(couriers.createdAt));
      return rows.map((c) => ({
        id: c.id,
        name: c.name,
        phone: c.phone,
        status: c.status,
        currentOrderId: c.currentOrderId,
      }));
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

      return toResponse(taken[0]!, courier.name);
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
      return toResponse(rows[0]!, courier?.name ?? null);
    });
  }

  /**
   * Статус доставки: PICKED_UP → DELIVERING → DELIVERED.
   * DELIVERING/DELIVERED синхронизируют статус заказа (та же транзакция).
   */
  async updateDeliveryStatus(
    tenantId: string,
    deliveryId: string,
    to: 'PICKED_UP' | 'DELIVERING' | 'DELIVERED',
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
      return toResponse(updated!, courier?.name ?? null);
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
      const fee = roundUpToRubbles(settings.deliveryBaseFeeKopecks + settings.deliveryPerKmKopecks * ((distance ?? 0) / 1000));
      return {
        inZone: true,
        distanceMeters: distance,
        fee: kopecksToRubbles(fee),
        estimatedMinutes: distance === null ? null : Math.round((distance / 1000) * 2) + 5,
      };
    });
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

function toResponse(row: typeof deliveryOrders.$inferSelect, courierName: string | null): DeliveryResponse {
  return {
    id: row.id,
    orderId: row.orderId,
    status: row.status,
    courierId: row.courierId,
    courierName,
    distanceMeters: row.distanceMeters,
    estimatedMinutes: row.estimatedMinutes,
    actualMinutes: row.actualMinutes,
    fee: kopecksToRubbles(row.feeKopecks),
    deliveryAddress: row.deliveryAddress,
    assignedAt: row.assignedAt?.toISOString() ?? null,
    pickedUpAt: row.pickedUpAt?.toISOString() ?? null,
    deliveredAt: row.deliveredAt?.toISOString() ?? null,
  };
}