import { Module, OnApplicationBootstrap } from '@nestjs/common';
import { Worker } from 'bullmq';
import { NotificationsModule } from '../modules/notifications/notifications.module';
import { NotificationsService } from '../modules/notifications/notifications.service';
import { AnalyticsModule } from '../modules/analytics/analytics.module';
import { AnalyticsService } from '../modules/analytics/analytics.service';
import { createNotificationsWorker } from './processors/notifications.processor';
import { createAggregationWorker } from './processors/aggregation.processor';
import { scheduleNightlyAggregation, closeQueues } from './queues';

/**
 * JobsModule: воркеры BullMQ + repeatable-джоба ночной агрегации.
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
    await scheduleNightlyAggregation();
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.allSettled(this.workers.map((w) => w.close()));
    await closeQueues();
  }
}