import { sql } from 'drizzle-orm';
import { drizzle, type NodePgClient } from 'drizzle-orm/node-postgres';
import { db, pool, type Database } from './connection';
import { tenants } from './schema/public/tenants';
import { AppError, ErrorCode } from '../common/errors/app-error';

/**
 * Drizzle-клиент, привязанный к транзакции с search_path тенанта.
 * Обычный Database предоставляет те же методы — различие в контексте выполнения.
 */
export type TenantTx = Database;

const SCHEMA_NAME_PATTERN = /^tenant_[a-z0-9_]{1,48}$/;

/**
 * Выполнить функцию в транзакции с `SET LOCAL search_path TO "<schema>", public`.
 * Имя схемы НИКОГДА не берётся из пользовательского ввода: тенант грузится из
 * public.tenants, schema_name проходит regex-валидацию перед интерполяцией.
 * Вне withTenantTx обращаться к тенантовым таблицам запрещено (арх-тест).
 */
export async function withTenantTx<T>(tenantId: string, fn: (tx: TenantTx) => Promise<T>): Promise<T> {
  const [tenant] = await db
    .select({ schemaName: tenants.schemaName })
    .from(tenants)
    .where(sql`${tenants.id} = ${tenantId}::uuid`)
    .limit(1);

  if (!tenant) {
    throw new AppError(ErrorCode.TENANT_NOT_FOUND, `Тенант ${tenantId} не найден`);
  }
  if (!SCHEMA_NAME_PATTERN.test(tenant.schemaName)) {
    throw new AppError(ErrorCode.TENANT_NOT_FOUND, `Тенант ${tenantId} повреждён (schema_name)`);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL search_path TO "${tenant.schemaName}", public`);
    const tx = drizzle(client as NodePgClient) as TenantTx;
    const result = await fn(tx);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}