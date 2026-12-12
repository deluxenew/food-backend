import { Logger } from '@nestjs/common';
import { Worker } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import { configuration } from '../../config/configuration';
import { customers } from '../../database/schema/tenant/customers';
import { withTenantTx } from '../../database/with-tenant-tx';
import { NOTIFICATIONS_QUEUE } from '../queues';
import { notificationJobSchema, type NotificationJobData } from '../notification-job';
import { NotificationsService } from '../../modules/notifications/notifications.service';

const logger = new Logger('notifications-worker');

/**
 * Worker очереди уведомлений: резолвит контакты клиента из тенантовой
 * схемы и диспетчерит по каналам шаблона (NotificationsService.send).
 */
export function createNotificationsWorker(service: NotificationsService): Worker {
  return new Worker(
    NOTIFICATIONS_QUEUE,
    async (job) => {
      const data = notificationJobSchema.parse(job.data) as NotificationJobData;

      // Контакты клиента: телефон/email из тенантовой схемы (для PUSH не нужны).
      let phone: string | null = null;
      let email: string | null = null;
      if (data.customerId) {
        const rows = await withTenantTx(data.tenantId, async (tx) =>
          tx
            .select({ phone: customers.phone, email: customers.email })
            .from(customers)
            .where(and(eq(customers.id, data.customerId!), eq(customers.tenantId, data.tenantId)))
            .limit(1),
        );
        phone = rows[0]?.phone ?? null;
        email = rows[0]?.email ?? null;
      }

      const vars = { ...(data.vars ?? {}) } as Record<string, string | number | null | undefined>;
      await service.send({
        tenantId: data.tenantId,
        templateSlug: data.templateSlug,
        customerId: data.customerId ?? null,
        userId: data.userId ?? null,
        phone,
        email,
        vars,
      });
      logger.debug(`Notification sent: ${data.templateSlug} → tenant ${data.tenantId}`);
    },
    { connection: { url: configuration().REDIS_URL }, concurrency: 5 },
  );
}