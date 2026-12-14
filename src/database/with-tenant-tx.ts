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
 * Таймауты транзакции (SET LOCAL — живут только внутри транзакции):
 *  - statement_timeout 15s — защита пула от зависших запросов;
 *  - lock_timeout 5s — ожидание row/advisory-локов ограничено (deadlock-free
 *    порядок локов см. tenant-lock.ts; если порядок нарушен — быстрая ошибка).
 * Значения — константы (не интерполяция пользовательского ввода).
 */
const STATEMENT_TIMEOUT = '15s';
const LOCK_TIMEOUT = '5s';

/**
 * Выполнить функцию в транзакции с `SET LOCAL search_path TO "<schema>", public`.
 * Имя схемы НИКОГДА не берётся из пользовательского ввода: тенант грузится из
 * public.tenants, schema_name проходит regex-валидацию перед интерполяцией.
 * Вне withTenantTx обращаться к тенантовым таблицам запрещено: арх-правило 5
 * (test/architecture/boundaries.spec.ts) — файл с импортами schema/tenant/** не
 * может тянуть соединение (db/pool) из database/connection.
 *
 * Graceful-деградация: на ошибке ROLLBACK обёрнут в try/catch (соединение могло
 * быть уже убито таймаутом). release(true) — ТОЛЬКО когда ROLLBACK не прошёл
 * (соединение действительно битое): pg-pool разрушает такой коннект вместо
 * возврата в idle. Исправный коннект после ошибки приложения (ROLLBACK прошёл)
 * возвращается в пул обычным release и годен к переиспользованию.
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
  // Соединение считается битым ТОЛЬКО если ROLLBACK не прошёл (разрыв/таймаут
  // убил сессию). Ошибка приложения при живом соединении — НЕ битое.
  let broken = false;
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
    await client.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    await client.query(`SET LOCAL search_path TO "${tenant.schemaName}", public`);
    const tx = drizzle(client as NodePgClient) as TenantTx;
    const result = await fn(tx);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Соединение разорвано (statement_timeout убивает транзакцию и сессию) —
      // помечаем как битое: в finally коннект уничтожается через release(true).
      broken = true;
    }
    throw error;
  } finally {
    // Битое соединение (ROLLBACK не прошёл) → release(true): pg-pool разрушает
    // коннект вместо возврата в idle — «битый» не переиспользуется.
    // Исправный (даже после ошибки приложения) → обычный возврат в пул.
    // Вызов единственный (повторный release бросает в pg-pool).
    client.release(broken ? true : undefined);
  }
}