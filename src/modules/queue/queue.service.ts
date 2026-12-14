import { Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { withTenantTx, type TenantTx } from '../../database/with-tenant-tx';
import { lockTenantQueue } from '../../database/tenant-lock';
import { assertTransition } from '../orders/order-state-machine';
import { queueItems } from '../../database/schema/tenant/queue-items';
import { stations } from '../../database/schema/tenant/stations';
import { orders } from '../../database/schema/tenant/orders';
import { orderItems } from '../../database/schema/tenant/order-items';
import { customers } from '../../database/schema/tenant/customers';
import { products } from '../../database/schema/tenant/products';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { writeOutboxEvent } from '../outbox/outbox.service';

/** Базовое время на позицию в очереди (мин), когда prep-time неизвестен. */
const BASE_PREP_MINUTES = 10;
/** Штраф за каждую позицию перед текущей (мин) — упрощённая модель ETA. */
const PER_POSITION_MINUTES = 5;

// Максимальный prep-time позиций заказа (подстановка колонки в SQL).
const productsPrep = products.preparationTimeMin;

export interface QueueEntry {
  id: string;
  orderId: string;
  orderNumber: number;
  orderStatus: string;
  position: number;
  stationId: string | null;
  stationName: string | null;
  /** Тип станции (GRILL/ASSEMBLY/PACKING/CUSTOM) — для группировки на планшете. */
  stationType: string | null;
  priority: number;
  estimatedMinutes: number;
  startedAt: string | null;
  createdAt: string;
  /** Имя клиента (join customers) — null для заказов без телефона. */
  customerName: string | null;
  /** Краткий состав заказа: «2× Шаурма, 1× Кола». */
  itemsSummary: string;
  /** Комментарий к заказу. */
  note: string | null;
}

@Injectable()
export class QueueService {
  /** Активная очередь: позиции, станции, ETA. */
  async getQueue(tenantId: string): Promise<QueueEntry[]> {
    return withTenantTx(tenantId, async (tx) => buildQueue(tx, tenantId));
  }

  /**
   * Пересчёт позиций и ETA (FOR UPDATE — гонки двух планшетов невозможны).
   * ETA = prep-order + (position-1) × PER_POSITION_MINUTES.
   */
  async recompute(tenantId: string): Promise<QueueEntry[]> {
    return withTenantTx(tenantId, async (tx) => {
      await lockTenantQueue(tx, tenantId);
      const locked = await tx
        .select()
        .from(queueItems)
        .where(and(eq(queueItems.tenantId, tenantId), isNull(queueItems.completedAt)))
        .orderBy(asc(queueItems.position))
        .for('update');

      if (locked.length > 0) {
        // Prep-time каждого заказа — максимум prep времени его позиций.
        // JOIN с products обязателен: колонка preparation_time_min живёт в
        // products, а не в order_items (без join — ошибка запроса).
        const orderIds = locked.map((i) => i.orderId);
        const prepRows = await tx
          .select({ orderId: orderItems.orderId, prep: sql<number>`COALESCE(MAX(${productsPrep}), 0)` })
          .from(orderItems)
          .innerJoin(products, eq(orderItems.productId, products.id))
          .where(inArray(orderItems.orderId, orderIds))
          .groupBy(orderItems.orderId);
        const prepMap = new Map(prepRows.map((r) => [r.orderId, r.prep]));

        for (const [index, item] of locked.entries()) {
          const position = index + 1;
          const prep = prepMap.get(item.orderId) ?? BASE_PREP_MINUTES;
          const eta = prep + (position - 1) * PER_POSITION_MINUTES;
          if (item.position !== position || item.estimatedMinutes !== eta) {
            await tx
              .update(queueItems)
              .set({ position, estimatedMinutes: eta })
              .where(eq(queueItems.id, item.id));
          }
        }
      }

      const queue = await buildQueue(tx, tenantId);
      await writeOutboxEvent(tx, {
        eventType: 'queue.updated',
        aggregateType: 'queue',
        aggregateId: tenantId,
        tenantId,
        payload: { v: 1, tenantId, positions: queue.map((q) => ({ orderId: q.orderId, position: q.position, eta: q.estimatedMinutes })) },
      });
      return queue;
    });
  }

  /**
   * Продвинуть заказ по станциям (GRILL → ASSEMBLY → PACKING по step_order).
   * Условие: заказ в статусе COOKING — иначе 409 ORDER_INVALID_TRANSITION без
   * каких-либо мутаций (кухня двигает только реально готовящийся заказ;
   * CONFIRMED-заказ сначала переводится в COOKING через PATCH /orders/:id/status).
   * После последней станции — completedAt; заказ автоматически переходит
   * COOKING → READY (outbox order.status_changed + queue.updated).
   */
  async advanceOrder(tenantId: string, orderId: string): Promise<QueueEntry[]> {
    return withTenantTx(tenantId, async (tx) => {
      // Лок очереди ПЕРВЫМ (правило порядка локов — см. tenant-lock.ts).
      await lockTenantQueue(tx, tenantId);
      const locked = await tx
        .select()
        .from(queueItems)
        .where(and(eq(queueItems.orderId, orderId), eq(queueItems.tenantId, tenantId), isNull(queueItems.completedAt)))
        .for('update')
        .limit(1);
      const item = locked[0];
      if (!item) throw new AppError(ErrorCode.NOT_FOUND, 'Заказ не в очереди');

      // Проверка статуса — ДО любых мутаций. FOR UPDATE на строке заказа:
      // параллельная смена статуса в другой транзакции невозможна, пока она открыта.
      const orderRows = await tx
        .select()
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
        .for('update')
        .limit(1);
      const order = orderRows[0];
      if (!order) throw new AppError(ErrorCode.NOT_FOUND, 'Заказ не найден');
      if (order.status !== 'COOKING') {
        throw new AppError(
          ErrorCode.ORDER_INVALID_TRANSITION,
          `Продвижение возможно только для заказа в статусе COOKING (текущий: ${order.status})`,
          { orderId, status: order.status, required: 'COOKING' },
        );
      }

      const stationRows = await tx
        .select()
        .from(stations)
        .where(and(eq(stations.tenantId, tenantId), eq(stations.isActive, true)))
        .orderBy(asc(stations.stepOrder));

      const currentIndex = stationRows.findIndex((s) => s.id === item.stationId);
      const next = currentIndex >= 0 ? stationRows[currentIndex + 1] : stationRows[0];

      if (next) {
        await tx
          .update(queueItems)
          .set({ stationId: next.id, startedAt: new Date() })
          .where(eq(queueItems.id, item.id));
      } else {
        // Станции закончились — позиция закрывается, заказ готов к выдаче.
        await tx.update(queueItems).set({ completedAt: new Date() }).where(eq(queueItems.id, item.id));

        // Авто-переход COOKING → READY (кухня закончила). Статус COOKING гарантирован
        // проверкой выше (строка под FOR UPDATE в этой же транзакции).
        assertTransition(order.status, 'READY');
        await tx
          .update(orders)
          .set({ status: 'READY', readyAt: new Date(), version: order.version + 1, updatedAt: new Date() })
          .where(eq(orders.id, order.id));
        await writeOutboxEvent(tx, {
          eventType: 'order.status_changed',
          aggregateType: 'order',
          aggregateId: order.id,
          tenantId,
          payload: { v: 1, orderId: order.id, orderNumber: order.orderNumber, from: order.status, to: 'READY' },
        });
        // Готовность заказа к выдаче — отдельное событие в той же транзакции:
        // проекция /client order:ready + уведомление (шаблон order_ready;
        // customerId диспетчер не несёт — NotificationsService резолвит его
        // из заказа по vars.orderId).
        await writeOutboxEvent(tx, {
          eventType: 'queue.order_ready',
          aggregateType: 'order',
          aggregateId: order.id,
          tenantId,
          payload: { v: 1, orderId: order.id, orderNumber: order.orderNumber },
        });
      }

      return this.recomputeInTx(tx, tenantId);
    });
  }

  /** Завершить позицию вручную (например, заказ забрали самовывозом). */
  async completeOrder(tenantId: string, orderId: string): Promise<QueueEntry[]> {
    return withTenantTx(tenantId, async (tx) => {
      await lockTenantQueue(tx, tenantId);
      const rows = await tx
        .update(queueItems)
        .set({ completedAt: new Date() })
        .where(and(eq(queueItems.orderId, orderId), eq(queueItems.tenantId, tenantId), isNull(queueItems.completedAt)))
        .returning({ id: queueItems.id });
      if (rows.length === 0) throw new AppError(ErrorCode.NOT_FOUND, 'Заказ не в активной очереди');
      return this.recomputeInTx(tx, tenantId);
    });
  }

  /** Пересчёт внутри уже открытой транзакции (без вложенного withTenantTx). */
  private async recomputeInTx(tx: TenantTx, tenantId: string): Promise<QueueEntry[]> {
    const locked = await tx
      .select()
      .from(queueItems)
      .where(and(eq(queueItems.tenantId, tenantId), isNull(queueItems.completedAt)))
      .orderBy(asc(queueItems.position))
      .for('update');

    for (const [index, item] of locked.entries()) {
      const position = index + 1;
      if (item.position !== position) {
        await tx.update(queueItems).set({ position }).where(eq(queueItems.id, item.id));
      }
    }

    const queue = await buildQueue(tx, tenantId);
    await writeOutboxEvent(tx, {
      eventType: 'queue.updated',
      aggregateType: 'queue',
      aggregateId: tenantId,
      tenantId,
      payload: { v: 1, tenantId, positions: queue.map((q) => ({ orderId: q.orderId, position: q.position, eta: q.estimatedMinutes })) },
    });
    return queue;
  }
}

async function buildQueue(tx: TenantTx, tenantId: string): Promise<QueueEntry[]> {
  const items = await tx
    .select()
    .from(queueItems)
    .where(and(eq(queueItems.tenantId, tenantId), isNull(queueItems.completedAt)))
    .orderBy(asc(queueItems.position));

  if (items.length === 0) return [];

  const orderIds = items.map((i) => i.orderId);

  const orderRows = await tx
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      status: orders.status,
      createdAt: orders.createdAt,
      customerId: orders.customerId,
      comment: orders.comment,
    })
    .from(orders)
    .where(inArray(orders.id, orderIds));
  const orderMap = new Map(orderRows.map((o) => [o.id, o]));

  // Имена клиентов пачкой (для отображения на кухонном планшете).
  const customerIds = [...new Set(orderRows.map((o) => o.customerId).filter((id): id is string => id !== null))];
  const customerRows = customerIds.length
    ? await tx.select({ id: customers.id, name: customers.name }).from(customers).where(inArray(customers.id, customerIds))
    : [];
  const customerMap = new Map(customerRows.map((c) => [c.id, c.name]));

  // Состав позиций пачкой — строка «2× Шаурма, 1× Кола» для карточки очереди.
  const itemRows = await tx
    .select({ orderId: orderItems.orderId, name: orderItems.productNameSnapshot, quantity: orderItems.quantity })
    .from(orderItems)
    .where(inArray(orderItems.orderId, orderIds));
  const itemsByOrder = new Map<string, string[]>();
  for (const row of itemRows) {
    const list = itemsByOrder.get(row.orderId) ?? [];
    list.push(`${row.quantity}× ${row.name}`);
    itemsByOrder.set(row.orderId, list);
  }

  const stationRows = await tx.select().from(stations).where(eq(stations.tenantId, tenantId));
  const stationMap = new Map(stationRows.map((s) => [s.id, s]));

  return items.map((item) => {
    const order = orderMap.get(item.orderId);
    const station = item.stationId ? stationMap.get(item.stationId) : undefined;
    return {
      id: item.id,
      orderId: item.orderId,
      orderNumber: order?.orderNumber ?? 0,
      orderStatus: order?.status ?? 'UNKNOWN',
      position: item.position,
      stationId: item.stationId,
      stationName: station?.name ?? null,
      stationType: station?.type ?? null,
      priority: item.priority,
      estimatedMinutes: item.estimatedMinutes,
      startedAt: item.startedAt?.toISOString() ?? null,
      createdAt: item.createdAt.toISOString(),
      customerName: order?.customerId ? (customerMap.get(order.customerId) ?? null) : null,
      itemsSummary: (itemsByOrder.get(item.orderId) ?? []).join(', '),
      note: order?.comment ?? null,
    };
  });
}