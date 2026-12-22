import { Queue } from 'bullmq';
import { configuration } from '../config/configuration';

export const NOTIFICATIONS_QUEUE = 'notifications';
export const AGGREGATION_QUEUE = 'aggregation';
export const CLEANUP_QUEUE = 'cleanup';
export const FILE_CLEANUP_QUEUE = 'file-cleanup';

const connection = { url: configuration().REDIS_URL };

/** Очередь уведомлений (web-push/email/sms-джобы из outbox-событий).
 *  completed-джобы хранятся сутки — окно дедупликации по jobId evt-{id}. */
export const notificationsQueue = new Queue(NOTIFICATIONS_QUEUE, {
  connection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: { age: 86400, count: 50000 },
    removeOnFail: { age: 604800 },
  },
});

/** Очередь ночных агрегаций (идемпотентные upsert статистики). */
export const aggregationQueue = new Queue(AGGREGATION_QUEUE, {
  connection,
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: 'fixed', delay: 5000 },
    removeOnComplete: 100,
    removeOnFail: 100,
  },
});

/** Repeatable-джоба ночной агрегации: 03:00 ежедневно. */
export async function scheduleNightlyAggregation(): Promise<void> {
  await aggregationQueue.add(
    'nightly',
    {},
    { repeat: { pattern: '0 3 * * *' }, jobId: 'nightly-aggregation' },
  );
}

/** Очередь ночной очистки истёкших технических строк (idempotency/refresh/outbox). */
export const cleanupQueue = new Queue(CLEANUP_QUEUE, {
  connection,
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: 'fixed', delay: 10000 },
    removeOnComplete: 30,
    removeOnFail: 30,
  },
});

/** Repeatable-джоба очистки: 04:30 ежедневно (после агрегации 03:00). */
export async function scheduleCleanup(): Promise<void> {
  await cleanupQueue.add('cleanup', {}, { repeat: { pattern: '30 4 * * *' }, jobId: 'nightly-cleanup' });
}

/**
 * Очередь физического удаления объектов из провайдера хранилища
 * (outbox `file.deleted` — soft-delete реестра файлов, фаза 3).
 * storage.delete идемпотентен (объект отсутствует = успех); jobId evt-{id}
 * из диспетчера дедуплицирует повторный драйн.
 */
export const fileCleanupQueue = new Queue(FILE_CLEANUP_QUEUE, {
  connection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 5000 },
    removeOnComplete: { age: 86400, count: 10000 },
    removeOnFail: { age: 604800 },
  },
});

export async function closeQueues(): Promise<void> {
  await Promise.allSettled([
    notificationsQueue.close(),
    aggregationQueue.close(),
    cleanupQueue.close(),
    fileCleanupQueue.close(),
  ]);
}