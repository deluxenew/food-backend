import Redis from 'ioredis';
import { configuration } from '../config/configuration';

/** Основной клиент (кэш, throttler, pub/sub publisher). */
export const redis = new Redis(configuration().REDIS_URL, { maxRetriesPerRequest: 3 });

/** Выделенный subscriber (ioredis требует отдельное соединение для subscribe). */
export const redisSubscriber = new Redis(configuration().REDIS_URL, { maxRetriesPerRequest: 3 });

export async function closeRedis(): Promise<void> {
  await Promise.allSettled([redis.quit(), redisSubscriber.quit()]);
}