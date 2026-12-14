/**
 * Публичный список тенантов для webhook'ов провайдера платежей (провайдер не
 * шлёт tenant-заголовки — платёж ищется перебором ACTIVE-тенантов). Файл НЕ
 * импортирует тенант-схемы — арх-правило 5 (boundaries.spec.ts): payments.service
 * обращается к payments/orders только через withTenantTx.
 */
import { eq } from 'drizzle-orm';
import { db } from '../../database/connection';
import { tenants } from '../../database/schema/public/tenants';

/** ID всех ACTIVE-тенантов (платформа, public.tenants). */
export async function listActiveTenantIds(): Promise<string[]> {
  const rows = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.status, 'ACTIVE'));
  return rows.map((r) => r.id);
}