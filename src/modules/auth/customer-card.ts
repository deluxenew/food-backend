/**
 * Карточка клиента в тенантовой схеме (customers). Файл НЕ импортирует
 * соединение — только withTenantTx (арх-правило 5, boundaries.spec.ts):
 * auth.service работает с public-таблицами, тенантовые upsert'ы вынесены сюда.
 */
import { withTenantTx } from '../../database/with-tenant-tx';
import { customers } from '../../database/schema/tenant/customers';

/** Upsert карточки клиента по связке tenant+phone (гостевой вход / регистрация). */
export async function upsertCustomerCard(
  tenantId: string,
  data: { name: string; phone: string; email: string | null },
): Promise<void> {
  await withTenantTx(tenantId, async (tx) => {
    await tx
      .insert(customers)
      .values({ tenantId, name: data.name, phone: data.phone, email: data.email })
      .onConflictDoUpdate({
        target: [customers.tenantId, customers.phone],
        set: { name: data.name, email: data.email, updatedAt: new Date() },
      });
  });
}