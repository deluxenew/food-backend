import { Logger } from '@nestjs/common';
import { Worker } from 'bullmq';
import { eq } from 'drizzle-orm';
import { db } from '../../database/connection';
import { tenants } from '../../database/schema/public/tenants';
import { configuration } from '../../config/configuration';
import { COURIER_WATCHDOG_QUEUE } from '../queues';
import { scanCourierGeoForTenant } from '../../modules/delivery/courier-watchdog';

const logger = new Logger('courier-watchdog-worker');

/**
 * K2 «Ответственная доставка» (§5): worker watchdog гео-молчания курьеров —
 * repeat-джоба каждые 15 с (scheduleCourierWatchdog). Обход ACTIVE-тенантов;
 * ошибка одного тенанта не останавливает остальные (try/catch на тенант).
 * Тихий тик (нет нарушений) — debug-лог; нарушения логируются в самом скане.
 */
export function createCourierWatchdogWorker(): Worker {
  return new Worker(
    COURIER_WATCHDOG_QUEUE,
    async () => {
      const activeTenants = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.status, 'ACTIVE'));
      let checked = 0;
      let geoLost = 0;
      let alerted = 0;
      for (const tenant of activeTenants) {
        try {
          const result = await scanCourierGeoForTenant(tenant.id);
          checked += result.checked;
          geoLost += result.geoLost;
          alerted += result.alerted;
        } catch (err) {
          logger.error(`Watchdog: тенант ${tenant.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (geoLost > 0 || alerted > 0) {
        logger.warn(`Watchdog scan: тенантов=${activeTenants.length}, курьеров=${checked}, geo_lost=${geoLost}, алертов=${alerted}`);
      } else {
        logger.debug(`Watchdog scan: тенантов=${activeTenants.length}, курьеров=${checked}, нарушений нет`);
      }
    },
    { connection: { url: configuration().REDIS_URL }, concurrency: 1 },
  );
}