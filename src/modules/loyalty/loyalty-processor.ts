/**
 * R2.1a: начисление баллов по outbox-событию COMPLETED.
 * Идемпотентность: частичный UNIQUE(order_id, type) для EARN + блокировка
 * строки счёта (FOR UPDATE) сериализует конкурентные начисления клиента.
 */
import { and, eq } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { orders } from '../../database/schema/tenant/orders';
import { tenantSettings } from '../../database/schema/tenant/tenant-settings';
import { loyaltyAccounts } from '../../database/schema/tenant/loyalty-accounts';
import { loyaltyTransactions } from '../../database/schema/tenant/loyalty-transactions';
import { parseLoyaltySettings, pointsForOrder } from './loyalty';

/**
 * @returns начисленные баллы (0 — выключено/нечего начислять/уже начислено).
 */
export async function accrueForCompletedOrder(tenantId: string, orderId: string): Promise<number> {
  return withTenantTx(tenantId, async (tx) => {
    const [order] = await tx
      .select({ id: orders.id, customerId: orders.customerId, status: orders.status, totalKopecks: orders.totalKopecks })
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
      .limit(1);
    // Гость без карточки клиента баллов не получает.
    if (!order || order.status !== 'COMPLETED' || !order.customerId) return 0;

    const [settings] = await tx
      .select({ loyaltySettings: tenantSettings.loyaltySettings })
      .from(tenantSettings)
      .where(eq(tenantSettings.tenantId, tenantId))
      .limit(1);
    const loyalty = parseLoyaltySettings(settings?.loyaltySettings);
    if (!loyalty.enabled) return 0;

    const earned = pointsForOrder(order.totalKopecks, loyalty.earnPercent);
    if (earned <= 0) return 0;

    // Строка счёта существует → её блокировка сериализует конкурентов.
    await tx.insert(loyaltyAccounts).values({ customerId: order.customerId }).onConflictDoNothing();
    const [account] = await tx
      .select({ balance: loyaltyAccounts.balancePoints })
      .from(loyaltyAccounts)
      .where(eq(loyaltyAccounts.customerId, order.customerId))
      .for('update');
    const balance = account?.balance ?? 0;

    const inserted = await tx
      .insert(loyaltyTransactions)
      .values({
        customerId: order.customerId,
        orderId: order.id,
        type: 'EARN',
        points: earned,
        balanceAfter: balance + earned,
        comment: `Начисление за заказ №${order.id.slice(0, 8)}`,
      })
      .onConflictDoNothing()
      .returning({ id: loyaltyTransactions.id });
    if (inserted.length === 0) return 0; // за заказ уже начислено

    await tx
      .update(loyaltyAccounts)
      .set({ balancePoints: balance + earned, updatedAt: new Date() })
      .where(eq(loyaltyAccounts.customerId, order.customerId));
    return earned;
  });
}
