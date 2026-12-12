import { Logger } from '@nestjs/common';
import { Worker } from 'bullmq';
import { configuration } from '../../config/configuration';
import { db } from '../../database/connection';
import { tenants } from '../../database/schema/public/tenants';
import { AGGREGATION_QUEUE } from '../queues';
import { AnalyticsService } from '../../modules/analytics/analytics.service';

const logger = new Logger('aggregation-worker');

/**
 * Worker ночных агрегаций: для каждого ACTIVE-тенанта идемпотентно
 * пересчитывает order_stats_daily/ad_stats_daily за вчера.
 */
export function createAggregationWorker(analytics: AnalyticsService): Worker {
  return new Worker(
    AGGREGATION_QUEUE,
    async () => {
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const tenantRows = await db.select({ id: tenants.id, slug: tenants.slug }).from(tenants);
      for (const tenant of tenantRows) {
        try {
          await analytics.aggregateDay(tenant.id, yesterday);
        } catch (err) {
          logger.error(`Агрегация tenant=${tenant.slug} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      logger.log(`Nightly aggregation done for ${tenantRows.length} tenants`);
    },
    { connection: { url: configuration().REDIS_URL }, concurrency: 1 },
  );
}