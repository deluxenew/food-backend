/**
 * setupFiles e2e: каждый файл стартует с чистым состоянием rate-limit'ов.
 * Счётчики троттлера (throttle:*) и S5-логин-счётчики (login:bruteforce:*) —
 * транзитное инфраструктурное состояние, не тестовые данные. Файлы идут
 * последовательно (fileParallelism: false), но IP-лимит логина (10/мин)
 * копился бы между файлами (в прогоне ~40 логинов) и ронял 429-ками
 * соседние спеки. Сброс перед каждым файлом это исключает.
 */
import 'dotenv/config';
import { Redis } from 'ioredis';

async function resetRateLimits(): Promise<void> {
  const url = process.env.REDIS_URL ?? 'redis://localhost:6379';
  const redis = new Redis(url, { maxRetriesPerRequest: 2, retryStrategy: () => null });
  try {
    for (const pattern of ['throttle:*', 'login:bruteforce:*', 'otp:verify-fail:*']) {
      let cursor = '0';
      do {
        const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
        cursor = next;
        if (keys.length > 0) await redis.del(keys);
      } while (cursor !== '0');
    }
  } finally {
    redis.disconnect();
  }
}

// Vitest импортирует setup-файлы как модули и НЕ вызывает экспорт —
// сброс выполняем на уровне модуля (top-level await) перед каждым файлом.
await resetRateLimits();
