import { Queue } from 'bullmq';
import { configuration } from '../config/configuration';

export const NOTIFICATIONS_QUEUE = 'notifications';
export const AGGREGATION_QUEUE = 'aggregation';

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

export async function closeQueues(): Promise<void> {
  await Promise.allSettled([notificationsQueue.close(), aggregationQueue.close()]);
}