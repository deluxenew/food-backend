import { z } from 'zod';
import { fileCleanupQueue } from './queues';

/**
 * Контракт задачи физического удаления файла из провайдера хранилища
 * (payload outbox-события `file.deleted`: key + tenantId).
 */
export const fileCleanupJobSchema = z.object({
  key: z.string().min(1),
  tenantId: z.string().uuid().optional(),
});

export type FileCleanupJobData = z.infer<typeof fileCleanupJobSchema>;

/** Постановка задачи удаления файла (используется outbox-диспетчером).
 *  jobId — дедупликация BullMQ (evt-{outboxId}): повторная обработка
 *  того же события не создаёт второй job; storage.delete идемпотентен. */
export async function enqueueFileCleanup(data: FileCleanupJobData, jobId?: string): Promise<void> {
  await fileCleanupQueue.add('delete', data, jobId ? { jobId } : undefined);
}