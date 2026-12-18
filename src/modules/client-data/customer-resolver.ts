/**
 * Резолв карточки клиента тенанта по public.users.id (R1.4b).
 * Отдельный файл: только публичное соединение, без tenant-таблиц
 * (арх-правило 5). Возвращает email/телефон для поиска карточки.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '../../database/connection';
import { users } from '../../database/schema/public/users';

export interface CustomerIdentity {
  email: string | null;
  phone: string | null;
}

export async function identityForUser(userId: string, tenantId: string): Promise<CustomerIdentity | null> {
  const [row] = await db
    .select({ email: users.email, phone: users.phone, tenantId: users.tenantId })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.tenantId, tenantId)))
    .limit(1);
  return row ? { email: row.email, phone: row.phone } : null;
}
