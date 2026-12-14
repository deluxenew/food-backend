import { Module, OnApplicationBootstrap } from '@nestjs/common';
import { Worker } from 'bullmq';
import { NotificationsModule } from '../modules/notifications/notifications.module';
import { NotificationsService } from '../modules/notifications/notifications.service';
import { AnalyticsModule } from '../modules/analytics/analytics.module';
import { AnalyticsService } from '../modules/analytics/analytics.service';
import { createNotificationsWorker } from './processors/notifications.processor';
import { createAggregationWorker } from './processors/aggregation.processor';
import { createCleanupWorker } from './processors/cleanup.processor';
import { scheduleNightlyAggregation, scheduleCleanup, closeQueues } from './queues';

/**
 * JobsModule: воркеры BullMQ + repeatable-джобы (агрегация 03:00, очистка 04:30).
 * Используется и в API-процессе (worker.ts), и в едином процессе.
 */
@Module({
  imports: [NotificationsModule, AnalyticsModule],
})
export class JobsModule implements OnApplicationBootstrap {
  private workers: Worker[] = [];

  constructor(
    private readonly notifications: NotificationsService,
    private readonly analytics: AnalyticsService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    this.workers.push(createNotificationsWorker(this.notifications));
    this.workers.push(createAggregationWorker(this.analytics));
    this.workers.push(createCleanupWorker());
    await scheduleNightlyAggregation();
    await scheduleCleanup();
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.allSettled(this.workers.map((w) => w.close()));
    await closeQueues();
  }
}