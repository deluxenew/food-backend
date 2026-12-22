import { Logger } from '@nestjs/common';
import { Worker } from 'bullmq';
import { configuration } from '../../config/configuration';
import type { StorageProvider } from '../../common/storage/storage-provider';
import { FILE_CLEANUP_QUEUE } from '../queues';
import { fileCleanupJobSchema, type FileCleanupJobData } from '../file-cleanup-job';

const logger = new Logger('file-cleanup-worker');

/**
 * Обработка задачи удаления файла: объект физически удаляется из провайдера
 * хранилища (outbox `file.deleted` — soft-delete строки реестра files).
 * Идемпотентно: объект уже отсутствует (ENOENT на диске / 404 в S3) —
 * delete провайдера возвращает успех (повторная доставка события безопасна).
 * Чистая функция — юнит-тесты без Redis/BullMQ-воркера.
 */
export async function processFileCleanup(data: unknown, storage: StorageProvider): Promise<void> {
  const job: FileCleanupJobData = fileCleanupJobSchema.parse(data);
  await storage.delete(job.key);
  logger.debug(`File deleted: ${job.key}${job.tenantId ? ` (tenant ${job.tenantId})` : ''}`);
}

/**
 * Worker очереди file-cleanup: физическое удаление объектов хранилища
 * по событиям outbox `file.deleted` (атомарность soft-delete + событие).
 */
export function createFileCleanupWorker(storage: StorageProvider): Worker {
  return new Worker(
    FILE_CLEANUP_QUEUE,
    async (job) => processFileCleanup(job.data, storage),
    { connection: { url: configuration().REDIS_URL }, concurrency: 2 },
  );
}