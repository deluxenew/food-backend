import { and, eq, inArray, or, type SQL } from 'drizzle-orm';
import { outboxEvents } from '../../database/schema/public/outbox-events';

/**
 * S8: условие outbox для sync:resume курьера (/staff, роль COURIER) —
 * только свои назначения (`aggregateType='delivery'`, `aggregateId IN свои`)
 * и связанные заказы (`aggregateType='order'`). Пустой список доставок →
 * null: registerResume отдаёт пустые события без похода в БД.
 * Вынесено в отдельный модуль (без side-effect импортов) для юнит-тестов.
 */
export function courierResumeScope(deliveryIds: string[], orderIds: string[]): SQL | null {
  const branches: SQL[] = [];
  if (deliveryIds.length > 0) {
    branches.push(and(eq(outboxEvents.aggregateType, 'delivery'), inArray(outboxEvents.aggregateId, deliveryIds))!);
  }
  if (orderIds.length > 0) {
    branches.push(and(eq(outboxEvents.aggregateType, 'order'), inArray(outboxEvents.aggregateId, orderIds))!);
  }
  if (branches.length === 0) return null;
  if (branches.length === 1) return branches[0]!;
  return or(...branches) ?? null;
}