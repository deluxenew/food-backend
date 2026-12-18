/**
 * R1.5a: stub-процессор refund.requested — отдельный файл по арх-правилу 5
 * (тенантовые таблицы только через withTenantTx, без публичного db/pool).
 */
import { and, eq } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { payments } from '../../database/schema/tenant/payments';

/** Оплаченный платёж → REFUNDED; повтор события идемпотентен (WHERE status=PAID). */
export async function processRefund(tenantId: string, paymentId: string): Promise<void> {
  await withTenantTx(tenantId, async (tx) => {
    await tx
      .update(payments)
      .set({ status: 'REFUNDED', updatedAt: new Date() })
      .where(and(eq(payments.id, paymentId), eq(payments.status, 'PAID')));
  });
}
