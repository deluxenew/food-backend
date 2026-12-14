import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { PoolClient } from 'pg';
import { configuration } from '../config/configuration';
import { Logger } from '@nestjs/common';
import { pool } from './connection';

const logger = new Logger('tenant-schema');

const SCHEMA_NAME_PATTERN = /^tenant_[a-z0-9_]{1,48}$/;

function migrationsBaseDir(): string {
  const env = configuration();
  return env.MIGRATIONS_DIR || path.join(process.cwd(), 'src', 'database', 'migrations');
}

/**
 * CREATE SCHEMA + применение tenant-миграций к схеме.
 * Вызывается из провижининга тенанта (tenants.service) и из seed.
 * SQL неквалифицирован: search_path[0] = новая схема.
 */
export async function provisionTenantSchema(client: PoolClient, schemaName: string): Promise<void> {
  if (!SCHEMA_NAME_PATTERN.test(schemaName)) {
    throw new Error(`Невалидное имя схемы: ${schemaName}`);
  }
  await client.query(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`);

  const dir = path.join(migrationsBaseDir(), 'tenant');
  let files: string[] = [];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  } catch {
    throw new Error(`Каталог tenant-миграций не найден: ${dir}`);
  }

  await client.query(`SET LOCAL search_path TO "${schemaName}", public`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name varchar(200) PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
  const applied = new Set(rows.map((r) => r.name));

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = await readFile(path.join(dir, file), 'utf8');
    logger.log(`Схема ${schemaName}: применяю ${file}`);
    await client.query(sql);
    await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
  }
}

/**
 * Провижининг схемы нового тенанта: BEGIN + CREATE SCHEMA + tenant-миграции
 * + COMMIT в одной транзакции соединения. Вызывается после INSERT public.tenants
 * (tenants.service / scripts/create-tenant). Файл не импортирует тенант-схемы —
 * правило 5 (boundaries.spec.ts) не нарушается.
 */
export async function provisionSchema(schemaName: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await provisionTenantSchema(client, schemaName);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}