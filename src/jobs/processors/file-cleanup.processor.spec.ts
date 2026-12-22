/**
 * Юнит: file-cleanup processor (фаза 3 «Файлы в облаке») — processFileCleanup
 * как чистая функция (без Redis/BullMQ-воркера; очереди замоканы на этапе импорта):
 *  - валидные данные → storage.delete(key);
 *  - данные без tenantId (ключ из payload) — тоже удаляет;
 *  - невалидные данные (нет/пустой key) → ошибка zod (джоба фейлится, retry BullMQ);
 *  - ошибка storage.delete пробрасывается (retry/backoff очереди).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  /** Ключи, переданные в storage.delete. */
  deletedKeys: [] as string[],
  /** Ошибка, которую вернёт storage.delete (для теста retry-ветки). */
  deleteError: null as Error | null,
}));

// queues.ts строит BullMQ-объекты на импорте (нужен Redis) — замокываем модуль.
vi.mock('../queues', () => ({
  FILE_CLEANUP_QUEUE: 'file-cleanup',
  fileCleanupQueue: { add: vi.fn(), close: vi.fn() },
}));

import { processFileCleanup } from './file-cleanup.processor';
import type { StorageProvider } from '../../common/storage/storage-provider';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';

/** In-memory StorageProvider (только delete используется процессором). */
function fakeStorage(): StorageProvider {
  return {
    async upload(_buffer: Buffer, _key: string, _contentType: string): Promise<string> {
      throw new Error('не используется');
    },
    async get(_key: string): Promise<{ buffer: Buffer; contentType: string }> {
      throw new Error('не используется');
    },
    async delete(key: string): Promise<void> {
      if (mocks.deleteError) throw mocks.deleteError;
      mocks.deletedKeys.push(key);
    },
    async exists(_key: string): Promise<boolean> {
      return false;
    },
    getPublicUrl(key: string): string {
      return `https://storage.test/${key}`;
    },
    async getSignedUrl(key: string, _expiresInSeconds: number): Promise<string> {
      return `https://storage.test/${key}?signed=1`;
    },
  };
}

describe('processFileCleanup (фаза 3)', () => {
  beforeEach(() => {
    mocks.deletedKeys.length = 0;
    mocks.deleteError = null;
  });

  it('валидные данные → storage.delete(key)', async () => {
    await processFileCleanup({ key: 'tenant-t-1/menu/a.png', tenantId: TENANT_ID }, fakeStorage());
    expect(mocks.deletedKeys).toEqual(['tenant-t-1/menu/a.png']);
  });

  it('данные без tenantId → тоже удаляет (tenantId опционален для лога)', async () => {
    await processFileCleanup({ key: 'avatars/user.png' }, fakeStorage());
    expect(mocks.deletedKeys).toEqual(['avatars/user.png']);
  });

  it('нет key / пустой key → ошибка валидации, хранилище НЕ дёргается', async () => {
    await expect(processFileCleanup({}, fakeStorage())).rejects.toThrow();
    await expect(processFileCleanup({ key: '' }, fakeStorage())).rejects.toThrow();
    expect(mocks.deletedKeys).toEqual([]);
  });

  it('ошибка storage.delete пробрасывается (retry/backoff BullMQ)', async () => {
    mocks.deleteError = new Error('S3 недоступен');
    await expect(processFileCleanup({ key: 'tenant-t-1/menu/a.png' }, fakeStorage())).rejects.toThrow('S3 недоступен');
  });
});