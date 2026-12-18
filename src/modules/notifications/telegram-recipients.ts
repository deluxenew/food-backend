/**
 * Тенантовый резолв получателей Telegram (R1.2a) — отдельный файл по образцу
 * order-customer.ts (арх-правило 5): импортирует таблицы schema/tenant/** и
 * работает только через withTenantTx, соединение сюда НЕ тянет.
 */
import { and, eq } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { customers } from '../../database/schema/tenant/customers';
import { deliveryOrders } from '../../database/schema/tenant/delivery-orders';
import { couriers } from '../../database/schema/tenant/couriers';

export interface TelegramTenantContacts {
  /** Контакты карточки клиента заказа (tenant customers) для резолва users. */
  customerContact: { phone: string; email: string | null } | null;
  /** public.users.id курьера заказа (через couriers.userId), если назначен. */
  courierUserId: string | null;
}

/** Контакты клиента + курьер назначения для события заказа (одна транзакция чтения). */
export async function resolveTelegramTenantContacts(
  tenantId: string,
  input: { tenantCustomerId: string | null; orderId: string | null },
): Promise<TelegramTenantContacts> {
  return withTenantTx(tenantId, async (tx) => {
    let customerContact: TelegramTenantContacts['customerContact'] = null;
    if (input.tenantCustomerId) {
      const [row] = await tx
        .select({ phone: customers.phone, email: customers.email })
        .from(customers)
        .where(and(eq(customers.id, input.tenantCustomerId), eq(customers.tenantId, tenantId)))
        .limit(1);
      if (row) customerContact = { phone: row.phone, email: row.email };
    }

    let courierUserId: string | null = null;
    if (input.orderId) {
      const [delivery] = await tx
        .select({ courierId: deliveryOrders.courierId })
        .from(deliveryOrders)
        .where(and(eq(deliveryOrders.orderId, input.orderId), eq(deliveryOrders.tenantId, tenantId)))
        .limit(1);
      if (delivery?.courierId) {
        const [courier] = await tx
          .select({ userId: couriers.userId })
          .from(couriers)
          .where(eq(couriers.id, delivery.courierId))
          .limit(1);
        courierUserId = courier?.userId ?? null;
      }
    }

    return { customerContact, courierUserId };
  });
}
