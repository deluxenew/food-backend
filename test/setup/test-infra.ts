/**
 * globalSetup для e2e: проверяет доступность PostgreSQL/Redis, применяет
 * миграции и сидит демо-данные. Ожидаемые переменные — из .env (dotenv).
 *
 * Инфраструктура поднимается отдельно: docker compose up -d postgres redis.
 */
import { config as loadDotenv } from 'dotenv';
import { runMigrations } from '../../src/database/migrate';
import { runSeed } from '../../src/database/seed';

loadDotenv();

export async function setup(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    throw new Error('e2e: DATABASE_URL не задан (docker compose up -d postgres redis; .env из .env.example)');
  }
  if (!process.env.REDIS_URL) {
    throw new Error('e2e: REDIS_URL не задан');
  }

  // Redis: быстрый PING с ретраями (контейнер может ещё стартовать).
  const { Redis } = await import('ioredis');
  const probe = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 3, retryStrategy: () => null });
  try {
    await probe.ping();
  } finally {
    probe.disconnect();
  }

  await runMigrations(); // внутри закрывает свой пул
  await runSeed(); // идемпотентен; внутри закрывает свой пул
}

export async function teardown(): Promise<void> {
  // Закрываем пул, открытый runMigrations/runSeed в этом процессе.
  const { closeDatabase } = await import('../../src/database/connection');
  await closeDatabase();
}