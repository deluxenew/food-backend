/**
 * K2 «Ответственная доставка» (§5 норм): watchdog гео-молчания курьеров.
 *
 * Повторная джоба `courier-watchdog` (каждые 15 с, jobs-контур) обходит ACTIVE
 * тенанты и для каждого вызывает scanCourierGeoForTenant:
 *  - гео-молчание в смене > GEO_FRESHNESS_SECONDS → work_ready=false (авто) +
 *    outbox `courier.geo_lost` (журнал до delivery_events K4; realtime /staff +
 *    пуш-клиенту при активной доставке);
 *  - гео-молчание с активным заказом > GEO_ALERT_SECONDS → outbox
 *    `courier.geo_lost` (source='active_order') с NX-маркером дедупликации
 *    (один алерт на эпизод молчания; маркер снимается при возврате presence).
 *
 * Курьер без единой geo-записи не оценивается (возраст null): готовность без
 * координат разрешена (K1), а диспетчеризация K3 всё равно фильтрует по
 * свежести presence — ложных авто-выключений не возникает.
 *
 * work_ready выключается, назначение (currentOrderId/статус доставки) НЕ
 * снимается — это решение K3-диспетчеризации.
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { Logger } from '@nestjs/common';
import { withTenantTx } from '../../database/with-tenant-tx';
import { couriers } from '../../database/schema/tenant/couriers';
import { deliveryOrders } from '../../database/schema/tenant/delivery-orders';
import { orders } from '../../database/schema/tenant/orders';
import { LIVE_DELIVERY_STATUSES } from '../../common/geo/courier-location';
import {
  courierGeoAgeSeconds,
  clearGeoAlertMarker,
  setGeoAlertMarker,
} from '../../common/redis/courier-presence-cache';
import { configuration } from '../../config/configuration';
import { writeOutboxEvent } from '../outbox/outbox.service';

const logger = new Logger('courier-watchdog');

/** Решение watchdog по одному курьеру (чистая функция — юнит-тесты). */
export interface GeoWatchdogDecision {
  /** work_ready=false (авто) + outbox courier.geo_lost (source='shift'). */
  markNotReady: boolean;
  /** алерт «связь потеряна» (source='active_order'; NX-дедупликация). */
  alert: boolean;
}

export function decideCourierGeo(input: {
  ageSeconds: number | null;
  workReady: boolean;
  hasActiveDelivery: boolean;
  freshnessSeconds: number;
  alertSeconds: number;
}): GeoWatchdogDecision {
  // Нет geo-записей вообще — watchdog не судит (см. шапку файла).
  if (input.ageSeconds === null) return { markNotReady: false, alert: false };
  return {
    markNotReady: input.workReady && input.ageSeconds > input.freshnessSeconds,
    alert: input.hasActiveDelivery && input.ageSeconds > input.alertSeconds,
  };
}

export interface CourierGeoWatchdogResult {
  tenantId: string;
  /** Курьеров оценено (ready ∪ активные доставки). */
  checked: number;
  /** Курьеров, у которых work_ready выключен авто (event source='shift'). */
  geoLost: number;
  /** Алертов «связь потеряна» с активным заказом (source='active_order'). */
  alerted: number;
}

interface CourierGeoRow {
  courierId: string;
  courierName: string;
  workReady: boolean;
  activeOrderId: string | null;
  activeOrderNumber: number | null;
}

/**
 * Скан одного тенанта: ready-курьеры + курьеры с активной доставкой → оценка
 * возраста geo-presence → авто-выключение готовности и outbox-события
 * `courier.geo_lost` (в той же транзакции, что и UPDATE work_ready — атомарно).
 */
export async function scanCourierGeoForTenant(tenantId: string): Promise<CourierGeoWatchdogResult> {
  const env = configuration();
  const freshness = env.GEO_FRESHNESS_SECONDS;
  const alertSeconds = env.GEO_ALERT_SECONDS;

  return withTenantTx(tenantId, async (tx) => {
    const readyRows = await tx
      .select({ id: couriers.id, name: couriers.name, workReady: couriers.workReady })
      .from(couriers)
      .where(and(eq(couriers.tenantId, tenantId), eq(couriers.workReady, true), isNull(couriers.deletedAt)));

    const activeRows = await tx
      .select({
        courierId: deliveryOrders.courierId,
        courierName: couriers.name,
        orderId: deliveryOrders.orderId,
        orderNumber: orders.orderNumber,
      })
      .from(deliveryOrders)
      .innerJoin(couriers, eq(deliveryOrders.courierId, couriers.id))
      .innerJoin(orders, eq(deliveryOrders.orderId, orders.id))
      .where(
        and(
          eq(deliveryOrders.tenantId, tenantId),
          inArray(deliveryOrders.status, [...LIVE_DELIVERY_STATUSES]),
          isNull(couriers.deletedAt),
        ),
      );

    // Union: ready-курьеры + курьеры с активной доставкой (алерт возможен и
    // после авто-выключения готовности на предыдущем тике).
    const rows = new Map<string, CourierGeoRow>();
    for (const row of readyRows) {
      rows.set(row.id, { courierId: row.id, courierName: row.name, workReady: true, activeOrderId: null, activeOrderNumber: null });
    }
    for (const row of activeRows) {
      if (!row.courierId) continue;
      const existing = rows.get(row.courierId);
      if (existing) {
        existing.activeOrderId = row.orderId;
        existing.activeOrderNumber = row.orderNumber;
      } else {
        rows.set(row.courierId, {
          courierId: row.courierId,
          courierName: row.courierName,
          // workReady неизвестен без строки курьера (не ready) — для решения
          // достаточно факта активной доставки; берём current-состояние ниже.
          workReady: false,
          activeOrderId: row.orderId,
          activeOrderNumber: row.orderNumber,
        });
      }
    }

    const result: CourierGeoWatchdogResult = { tenantId, checked: rows.size, geoLost: 0, alerted: 0 };
    const now = Date.now();

    for (const row of rows.values()) {
      const ageSeconds = await courierGeoAgeSeconds(tenantId, row.courierId, now);
      const decision = decideCourierGeo({
        ageSeconds,
        workReady: row.workReady,
        hasActiveDelivery: row.activeOrderId !== null,
        freshnessSeconds: freshness,
        alertSeconds,
      });

      // Эпизод молчания закончился (presence свежий) — снимаем маркер алерта.
      if (ageSeconds !== null && ageSeconds <= Math.min(freshness, alertSeconds)) {
        await clearGeoAlertMarker(tenantId, row.courierId);
      }

      if (decision.markNotReady) {
        await tx.update(couriers).set({ workReady: false }).where(eq(couriers.id, row.courierId));
        await writeOutboxEvent(tx, {
          eventType: 'courier.geo_lost',
          aggregateType: 'courier',
          aggregateId: row.courierId,
          payload: {
            courierId: row.courierId,
            courierName: row.courierName,
            source: 'shift',
            ageSeconds: Math.round(ageSeconds ?? 0),
            ...(row.activeOrderId ? { orderId: row.activeOrderId, orderNumber: row.activeOrderNumber } : {}),
          },
          tenantId,
        });
        result.geoLost += 1;
        logger.warn(`K2 watchdog: курьер ${row.courierId} — гео-молчание ${Math.round(ageSeconds ?? 0)} с, готовность выключена`);
      }

      if (decision.alert) {
        // NX-маркер: один алерт на эпизод молчания (иначе — spam каждые 15 с).
        const newlyAlerted = await setGeoAlertMarker(tenantId, row.courierId);
        if (newlyAlerted) {
          await writeOutboxEvent(tx, {
            eventType: 'courier.geo_lost',
            aggregateType: 'courier',
            aggregateId: row.courierId,
            payload: {
              courierId: row.courierId,
              courierName: row.courierName,
              source: 'active_order',
              ageSeconds: Math.round(ageSeconds ?? 0),
              orderId: row.activeOrderId,
              orderNumber: row.activeOrderNumber,
            },
            tenantId,
          });
          result.alerted += 1;
          logger.warn(`K2 watchdog: алерт «связь потеряна» — курьер ${row.courierId}, заказ ${row.activeOrderNumber ?? row.activeOrderId}`);
        }
      }
    }

    return result;
  });
}