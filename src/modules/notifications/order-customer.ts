import { and, eq } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { orders } from '../../database/schema/tenant/orders';

/**
 * Резолв customer_id заказа из тенантовой схемы.
 *
 * Отдельный файл — арх-правило 5 (test/architecture/boundaries.spec.ts):
 * файл, импортирующий таблицы schema/tenant/**, не может тянуть соединение
 * (db/pool). NotificationsService работает через публичное соединение, а
 * тенантовые таблицы доступны только через withTenantTx — поэтому резолв
 * вынесен сюда (без импорта connection).
 *
 * null — заказ не найден либо гостевой (customer_id NULL): Push-уведомлению
 * некому адресовать (подписки ключуются по customerId).
 */
export async function resolveOrderCustomerId(tenantId: string, orderId: string): Promise<string | null> {
  const rows = await withTenantTx(tenantId, async (tx) =>
    tx
      .select({ customerId: orders.customerId })
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
      .limit(1),
  );
  return rows[0]?.customerId ?? null;
}