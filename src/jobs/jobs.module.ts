import { Inject, Module, OnApplicationBootstrap } from '@nestjs/common';
import { Worker } from 'bullmq';
import { NotificationsModule } from '../modules/notifications/notifications.module';
import { NotificationsService } from '../modules/notifications/notifications.service';
import { AnalyticsModule } from '../modules/analytics/analytics.module';
import { AnalyticsService } from '../modules/analytics/analytics.service';
import { StorageModule, STORAGE_PROVIDER } from '../common/storage/storage.module';
import type { StorageProvider } from '../common/storage/storage-provider';
import { createNotificationsWorker } from './processors/notifications.processor';
import { createAggregationWorker } from './processors/aggregation.processor';
import { createCleanupWorker } from './processors/cleanup.processor';
import { createFileCleanupWorker } from './processors/file-cleanup.processor';
import { scheduleNightlyAggregation, scheduleCleanup, closeQueues } from './queues';

/**
 * JobsModule: воркеры BullMQ + repeatable-джобы (агрегация 03:00, очистка 04:30,
 * file-cleanup — физическое удаление объектов хранилища по outbox file.deleted).
 * Используется и в API-процессе (worker.ts), и в едином процессе.
 */
@Module({
  imports: [NotificationsModule, AnalyticsModule, StorageModule],
})
export class JobsModule implements OnApplicationBootstrap {
  private workers: Worker[] = [];

  constructor(
    private readonly notifications: NotificationsService,
    private readonly analytics: AnalyticsService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    this.workers.push(createNotificationsWorker(this.notifications));
    this.workers.push(createAggregationWorker(this.analytics));
    this.workers.push(createCleanupWorker());
    this.workers.push(createFileCleanupWorker(this.storage));
    await scheduleNightlyAggregation();
    await scheduleCleanup();
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.allSettled(this.workers.map((w) => w.close()));
    await closeQueues();
  }
}