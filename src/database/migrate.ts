import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pool } from './connection';
import { configuration } from '../config/configuration';
import { Logger } from '@nestjs/common';

const logger = new Logger('migrate');

const SCHEMA_NAME_PATTERN = /^tenant_[a-z0-9_]{1,48}$/;

function migrationsBaseDir(): string {
  const env = configuration();
  if (env.MIGRATIONS_DIR) return env.MIGRATIONS_DIR;
  // Dev: tsx src/database/migrate.ts из корня проекта.
  const fromCwd = path.join(process.cwd(), 'src', 'database', 'migrations');
  return fromCwd;
}

async function listMigrations(dir: string): Promise<string[]> {
  try {
    const files = await readdir(dir);
    return files.filter((f) => f.endsWith('.sql')).sort();
  } catch {
    return [];
  }
}

interface ApplyOptions {
  /** search_path для применения: ['public'] или ['tenant_x', 'public']. */
  searchPath: string[];
}

async function applyPending(client: import('pg').PoolClient, dir: string, opts: ApplyOptions): Promise<number> {
  const files = await listMigrations(dir);
  if (files.length === 0) return 0;

  const searchPath = opts.searchPath.map((s) => `"${s}"`).join(', ');
  await client.query(`SET LOCAL search_path TO ${searchPath}`);
  // Таблица миграций — своя в каждой схеме (неквалифицированное имя → search_path[0]).
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name varchar(200) PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
  const applied = new Set(rows.map((r) => r.name));

  let count = 0;
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = await readFile(path.join(dir, file), 'utf8');
    logger.log(`Применяю ${opts.searchPath[0]}: ${file}`);
    await client.query(sql);
    await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    count += 1;
  }
  return count;
}

/**
 * Раннер: public-миграции, затем tenant-миграции к КАЖДОЙ схеме из
 * public.tenants (последовательно, с логом и остановкой при ошибке).
 */
export async function runMigrations(): Promise<void> {
  const base = migrationsBaseDir();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const publicCount = await applyPending(client, path.join(base, 'public'), { searchPath: ['public'] });
    await client.query('COMMIT');
    logger.log(`public: применено ${publicCount} миграций`);

    const { rows: tenants } = await client.query<{ slug: string; schema_name: string }>(
      'SELECT slug, schema_name FROM public.tenants ORDER BY created_at',
    );
    for (const tenant of tenants) {
      if (!SCHEMA_NAME_PATTERN.test(tenant.schema_name)) {
        throw new Error(`Тенант ${tenant.slug}: невалидное schema_name "${tenant.schema_name}"`);
      }
      await client.query('BEGIN');
      await client.query(`CREATE SCHEMA IF NOT EXISTS "${tenant.schema_name}"`);
      const applied = await applyPending(client, path.join(base, 'tenant'), {
        searchPath: [tenant.schema_name, 'public'],
      });
      await client.query('COMMIT');
      logger.log(`tenant ${tenant.slug} (${tenant.schema_name}): применено ${applied} миграций`);
    }
    logger.log('Миграции завершены');
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error(`Миграция прервана: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  } finally {
    client.release();
    // Пул закрывается только CLI-запуском; globalSetup e2e закрывает сам в teardown.
    if (require.main === module) await pool.end();
  }
}

if (require.main === module) {
  runMigrations().catch(() => process.exit(1));
}