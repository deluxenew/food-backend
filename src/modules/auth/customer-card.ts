/**
 * Карточка клиента в тенантовой схеме (customers). Файл НЕ импортирует
 * соединение — только withTenantTx (арх-правило 5, boundaries.spec.ts):
 * auth.service работает с public-таблицами, тенантовые upsert'ы вынесены сюда.
 *
 * A2 (P0): карточка — APPEND-ONLY по имени/email. При конфликте
 * (tenantId, phone) существующие поля НЕ перезаписываются: COALESCE-заполнение
 * только ПУСТЫХ полей. Иначе customerEntry/customerRegister с чужим именем/
 * email подменяли бы данные карточки жертвы (email карточки — доказательство
 * владения заказами в realtime, L2/A3).
 */
import { sql } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { customers } from '../../database/schema/tenant/customers';

/** Upsert карточки клиента по связке tenant+phone (существующие поля не затираются). */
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
        // COALESCE(существующее, новое): заполняются ТОЛЬКО пустые поля;
        // существующее имя/email не затираются ничем (включая dto.email = null).
        set: {
          name: sql`COALESCE(${customers.name}, ${data.name})`,
          email: sql`COALESCE(${customers.email}, ${data.email})`,
          updatedAt: new Date(),
        },
      });
  });
}