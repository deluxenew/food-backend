import { Logger } from '@nestjs/common';
import { Worker } from 'bullmq';
import { configuration } from '../../config/configuration';
import { CLEANUP_QUEUE } from '../queues';
import { runCleanup } from '../cleanup-job';

const logger = new Logger('cleanup-worker');

/**
 * Worker ночной очистки истёкших технических строк (public-схема).
 * Cron '30 4 * * *' — после ночной агрегации ('0 3 * * *').
 */
export function createCleanupWorker(): Worker {
  return new Worker(
    CLEANUP_QUEUE,
    async () => {
      const result = await runCleanup();
      logger.log(
        `Cleanup done: idempotency=${result.idempotencyKeys}, refresh=${result.refreshTokens}, ` +
          `passwordReset=${result.passwordResetTokens}, outbox=${result.outboxEvents}`,
      );
    },
    { connection: { url: configuration().REDIS_URL }, concurrency: 1 },
  );
}