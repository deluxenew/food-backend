import { Inject, Module, OnApplicationBootstrap } from '@nestjs/common';
import { Worker } from 'bullmq';
import { NotificationsModule } from '../modules/notifications/notifications.module';
import { NotificationsService } from '../modules/notifications/notifications.service';
import { TelegramService } from '../modules/notifications/telegram.service';
import { AnalyticsModule } from '../modules/analytics/analytics.module';
import { AnalyticsService } from '../modules/analytics/analytics.service';
import { StorageModule, STORAGE_PROVIDER } from '../common/storage/storage.module';
import type { StorageProvider } from '../common/storage/storage-provider';
import { configuration } from '../config/configuration';
import { createNotificationsWorker } from './processors/notifications.processor';
import { createAggregationWorker } from './processors/aggregation.processor';
import { createCleanupWorker } from './processors/cleanup.processor';
import { createFileCleanupWorker } from './processors/file-cleanup.processor';
import { createBillingMonitorWorker } from './processors/billing.processor';
import { createCourierWatchdogWorker } from './processors/courier-watchdog.processor';
import { createYandexBillingClient } from './yandex-billing';
import { scheduleNightlyAggregation, scheduleCleanup, scheduleBillingMonitor, scheduleCourierWatchdog, closeQueues } from './queues';

/**
 * JobsModule: воркеры BullMQ + repeatable-джобы (агрегация 03:00, очистка 04:30,
 * file-cleanup — физическое удаление объектов хранилища по outbox file.deleted,
 * billing-monitor 09:00 — баланс Яндекс.Облака < 500 ₽ → telegram SUPER_ADMIN,
 * courier-watchdog каждые 15 с — K2 гео-молчание курьеров).
 * Используется и в API-процессе (worker.ts), и в едином процессе.
 */
@Module({
  imports: [NotificationsModule, AnalyticsModule, StorageModule],
})
export class JobsModule implements OnApplicationBootstrap {
  private workers: Worker[] = [];

  // Явные @Inject: tsx (esbuild) не эмитит design:paramtypes для @Module(),
  // поэтому без токенов worker:dev падает с UndefinedDependencyException.
  constructor(
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(AnalyticsService) private readonly analytics: AnalyticsService,
    @Inject(TelegramService) private readonly telegram: TelegramService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    this.workers.push(createNotificationsWorker(this.notifications));
    this.workers.push(createAggregationWorker(this.analytics));
    this.workers.push(createCleanupWorker());
    this.workers.push(createFileCleanupWorker(this.storage));
    // K2: watchdog гео-молчания курьеров — repeat каждые 15 с (норма §5).
    this.workers.push(createCourierWatchdogWorker());
    await scheduleNightlyAggregation();
    await scheduleCleanup();
    await scheduleCourierWatchdog();
    // Фаза 5: мониторинг баланса Яндекс.Облака — repeat-джоба ставится только
    // при заданном YANDEX_CLOUD_BILLING_TOKEN: без токена проверка всегда
    // вернула бы null (пустая джоба не нужна).
    if (configuration().YANDEX_CLOUD_BILLING_TOKEN) {
      const billing = createYandexBillingClient();
      this.workers.push(
        createBillingMonitorWorker({
          fetchBalanceRub: () => billing.fetchBalanceRub(),
          sendAlert: (text) => this.telegram.sendPlatformAlert(text),
        }),
      );
      await scheduleBillingMonitor();
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.allSettled(this.workers.map((w) => w.close()));
    await closeQueues();
  }
}