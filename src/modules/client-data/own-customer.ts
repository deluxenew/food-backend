/**
 * Резолв карточки клиента текущего пользователя в тенанте (R1.4b, общий для R2.1a).
 * Отдельный файл: tenant-таблицы ТОЛЬКО через withTenantTx, без публичного
 * соединения (арх-правило 5). Имя/телефон берёт из identityForUser.
 */
import { and, eq, isNull, sql } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { customers } from '../../database/schema/tenant/customers';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { identityForUser } from './customer-resolver';

/** Карточка клиента текущего пользователя в тенанте (по email/телефону) или 404. */
export async function resolveOwnCustomerId(tenantId: string, userId: string): Promise<string> {
  const identity = await identityForUser(userId, tenantId);
  if (!identity) throw new AppError(ErrorCode.NOT_FOUND, 'Клиент не найден');
  return withTenantTx(tenantId, async (tx) => {
    const conditions = [eq(customers.tenantId, tenantId), isNull(customers.deletedAt)];
    const matches: string[] = [];
    if (identity.email) {
      const rows = await tx
        .select({ id: customers.id })
        .from(customers)
        .where(and(...conditions, sql`lower(${customers.email}) = ${identity.email.toLowerCase()}`))
        .limit(1);
      if (rows[0]) matches.push(rows[0].id);
    }
    if (identity.phone) {
      const rows = await tx
        .select({ id: customers.id })
        .from(customers)
        .where(and(...conditions, eq(customers.phone, identity.phone)))
        .limit(1);
      if (rows[0]) matches.push(rows[0].id);
    }
    const found = matches[0];
    if (!found) throw new AppError(ErrorCode.NOT_FOUND, 'Карточка клиента не найдена');
    return found;
  });
}