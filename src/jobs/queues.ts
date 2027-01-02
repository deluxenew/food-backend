import { Queue } from 'bullmq';
import { configuration } from '../config/configuration';

export const NOTIFICATIONS_QUEUE = 'notifications';
export const AGGREGATION_QUEUE = 'aggregation';
export const CLEANUP_QUEUE = 'cleanup';
export const FILE_CLEANUP_QUEUE = 'file-cleanup';
export const BILLING_MONITOR_QUEUE = 'billing-monitor';
export const COURIER_WATCHDOG_QUEUE = 'courier-watchdog';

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

/**
 * Очередь мониторинга баланса Яндекс.Облака (фаза 5): repeat-джоба 09:00
 * ежедневно. Баланс < 500 ₽ → telegram-алерт привязанным SUPER_ADMIN.
 * Repeat-джоба ставится JobsModule только при заданном
 * YANDEX_CLOUD_BILLING_TOKEN (без токена проверка всегда вернула бы null).
 */
export const billingMonitorQueue = new Queue(BILLING_MONITOR_QUEUE, {
  connection,
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: 'fixed', delay: 30000 },
    removeOnComplete: 30,
    removeOnFail: 30,
  },
});

/** Repeatable-джоба мониторинга биллинга: 09:00 ежедневно. */
export async function scheduleBillingMonitor(): Promise<void> {
  await billingMonitorQueue.add('billing-check', {}, { repeat: { pattern: '0 9 * * *' }, jobId: 'daily-billing-monitor' });
}

/**
 * K2 «Ответственная доставка»: очередь watchdog гео-молчания курьеров
 * (docs/courier-system.md §5): repeat каждые 15 с, обход ACTIVE-тенантов,
 * авто-выключение готовности + outbox courier.geo_lost / алерт «связь потеряна».
 */
export const courierWatchdogQueue = new Queue(COURIER_WATCHDOG_QUEUE, {
  connection,
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: 'fixed', delay: 5000 },
    removeOnComplete: 30,
    removeOnFail: 30,
  },
});

/** Repeatable-джоба watchdog: scan каждые 15 с (норма §5, не env). */
export async function scheduleCourierWatchdog(): Promise<void> {
  await courierWatchdogQueue.add('scan', {}, { repeat: { every: 15_000 }, jobId: 'courier-watchdog' });
}

export async function closeQueues(): Promise<void> {
  await Promise.allSettled([
    notificationsQueue.close(),
    aggregationQueue.close(),
    cleanupQueue.close(),
    fileCleanupQueue.close(),
    billingMonitorQueue.close(),
    courierWatchdogQueue.close(),
  ]);
}