/** Резолв контактов пользователя для проверки владения заказом (R1.5a). */
import { and, eq } from 'drizzle-orm';
import { db } from '../../database/connection';
import { users } from '../../database/schema/public/users';

export async function identityForOrderOwner(userId: string, tenantId: string): Promise<{ email: string | null; phone: string | null } | null> {
  const [row] = await db
    .select({ email: users.email, phone: users.phone })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.tenantId, tenantId), eq(users.role, 'CUSTOMER')))
    .limit(1);
  return row ? { email: row.email, phone: row.phone } : null;
}
