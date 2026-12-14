import { z } from 'zod';
import { notificationsQueue } from './queues';

/** Контракт задачи уведомления (payload из outbox-диспетчера). */
export const notificationJobSchema = z.object({
  templateSlug: z.string().min(1),
  tenantId: z.string().uuid(),
  customerId: z.string().uuid().nullable().optional(),
  userId: z.string().uuid().nullable().optional(),
  vars: z.record(z.string(), z.unknown()).optional(),
});

export type NotificationJobData = z.infer<typeof notificationJobSchema>;

/** Постановка задачи уведомления в очередь (используется диспетчером).
 *  jobId — дедупликация BullMQ (evt-{outboxId}): повторная обработка
 *  того же события не создаёт второй job. */
export async function enqueueNotification(data: NotificationJobData, jobId?: string): Promise<void> {
  await notificationsQueue.add('send', data, jobId ? { jobId } : undefined);
}