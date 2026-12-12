import { Injectable } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import type { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface';
import { redis } from '../../database/redis';

/**
 * Throttler-хранилище на Redis (ioredis): счётчики переживают рестарт
 * API и работают горизонтально (несколько инстансов — одна квота).
 */
@Injectable()
export class RedisThrottlerStorage implements ThrottlerStorage {
  async increment(key: string, ttl: number, limit: number, blockDuration: number, throttlerName: string): Promise<ThrottlerStorageRecord> {
    const counterKey = `throttle:${throttlerName}:${key}`;
    const blockKey = `throttle:block:${throttlerName}:${key}`;

    // Уже заблокирован — отдаём остаток блока.
    const blockTtlMs = await redis.pttl(blockKey);
    if (blockTtlMs > 0) {
      return {
        totalHits: limit,
        timeToExpire: ttl,
        isBlocked: true,
        timeToBlockExpire: Math.ceil(blockTtlMs / 1000),
      };
    }

    const totalHits = await redis.incr(counterKey);
    if (totalHits === 1) {
      await redis.expire(counterKey, ttl);
    }

    const isBlocked = totalHits > limit;
    if (isBlocked && blockDuration > 0) {
      await redis.set(blockKey, '1', 'EX', blockDuration);
    }

    const counterTtlMs = await redis.pttl(counterKey);
    return {
      totalHits,
      timeToExpire: counterTtlMs > 0 ? Math.ceil(counterTtlMs / 1000) : ttl,
      isBlocked,
      timeToBlockExpire: isBlocked && blockDuration > 0 ? blockDuration : 0,
    };
  }
}