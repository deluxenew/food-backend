import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { configuration } from '../config/configuration';

/**
 * Один pg-пул на процесс. Деньги — bigint колонки; в drizzle мапим в number
 * (копейки < 2^53, float никогда не используется для арифметики).
 */
export const pool = new Pool({
  connectionString: configuration().DATABASE_URL,
  max: 10,
});

export const db = drizzle(pool);

export type Database = typeof db;

export async function closeDatabase(): Promise<void> {
  await pool.end();
}