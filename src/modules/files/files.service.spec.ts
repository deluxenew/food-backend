/**
 * Юнит: FilesService — провайдер хранилища — in-memory fake, withTenantTx
 * замокан fake-tx (цепочки insert/select/update записывают вызовы).
 * Покрытие: upload (ключ tenant-<tid>/<category>/<uuid>.<ext>, запись реестра,
 * валидация assertImageFile до обращения к хранилищу), list (фильтр категории),
 * getById (404), getUsage (сумма/счётчик), softDelete (404; update + outbox
 * file.deleted с ключом в payload).
 */
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  /** Записи storage.upload (key, contentType, buffer). */
  storageCalls: [] as Array<{ key: string; contentType: string; size: number }>,
  /** Файлы fake-хранилища: key → { buffer, contentType }. */
  objects: new Map<string, { buffer: Buffer; contentType: string }>(),
  /** Вызовы withTenantTx (tenantId). */
  txCalls: [] as string[],
  /** insert(...).values(...) — записанные значения (files и outbox вместе). */
  inserted: [] as Array<Record<string, unknown>>,
  /** Строки, которые fake-select вернёт (настраивается тестом). */
  selectRows: [] as Array<Record<string, unknown>>,
  /** Строки, которые fake-update вернёт из returning(). */
  updateRows: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../database/connection', () => ({ db: {}, pool: { end: async () => {} } }));
vi.mock('../../database/with-tenant-tx', () => ({
  withTenantTx: (tenantId: string, fn: (tx: unknown) => Promise<unknown>) => {
    mocks.txCalls.push(tenantId);
    return fn(makeFakeTx());
  },
}));

function makeFakeTx(): unknown {
  return {
    insert: (_table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        mocks.inserted.push(values);
        return {
          returning: async () => {
            const row = { id: 'file-1', createdAt: new Date('2026-01-01T00:00:00Z'), ...values };
            return [row];
          },
        };
      },
    }),
    select: (_fields?: unknown) => ({
      from: (_table: unknown) => ({
        where: (_cond: unknown) => ({
          orderBy: (_expr: unknown) => ({ limit: async () => mocks.selectRows }),
          limit: async () => mocks.selectRows,
        }),
      }),
    }),
    update: (_table: unknown) => ({
      set: (_values: Record<string, unknown>) => ({
        where: (_cond: unknown) => ({ returning: async () => mocks.updateRows }),
      }),
    }),
  };
}

/** In-memory StorageProvider (тот же интерфейс, что у реальных провайдеров). */
class FakeStorage {
  async upload(buffer: Buffer, key: string, contentType: string): Promise<string> {
    mocks.storageCalls.push({ key, contentType, size: buffer.length });
    mocks.objects.set(key, { buffer, contentType });
    return `https://storage.test/${key}`;
  }
  async get(key: string): Promise<{ buffer: Buffer; contentType: string }> {
    const object = mocks.objects.get(key);
    if (!object) throw new Error(`нет файла ${key}`);
    return object;
  }
  async delete(key: string): Promise<void> {
    mocks.objects.delete(key);
  }
  async exists(key: string): Promise<boolean> {
    return mocks.objects.has(key);
  }
  getPublicUrl(key: string): string {
    return `https://storage.test/${key}`;
  }
  async getSignedUrl(key: string): Promise<string> {
    return `https://storage.test/${key}?signed=1`;
  }
}

import { FilesService } from './files.service';
import { AppError, ErrorCode } from '../../common/errors/app-error';

/** Валидный 1×1 PNG (magic bytes проверяются assertImageFile). */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function makeService(): FilesService {
  return new FilesService(new FakeStorage() as never);
}

function reset(): void {
  mocks.storageCalls.length = 0;
  mocks.objects.clear();
  mocks.txCalls.length = 0;
  mocks.inserted.length = 0;
  mocks.selectRows.length = 0;
  mocks.updateRows.length = 0;
}

describe('FilesService', () => {
  it('upload: ключ tenant-<tid>/<category>/<uuid>.<ext>, storage.upload + insert реестра', async () => {
    reset();
    const service = makeService();
    const record = await service.upload('t-1', 'menu', { buffer: TINY_PNG, mimetype: 'image/png', size: TINY_PNG.length }, 'photo.png');

    expect(mocks.txCalls).toEqual(['t-1']);
    expect(mocks.storageCalls).toHaveLength(1);
    const call = mocks.storageCalls[0]!;
    expect(call.key).toMatch(/^tenant-t-1\/menu\/[0-9a-f-]{36}\.png$/);
    expect(call.contentType).toBe('image/png');
    // Реестр: insert files + insert outbox? Нет — upload не пишет outbox.
    const fileInsert = mocks.inserted.find((v) => 'key' in v)!;
    expect(fileInsert).toMatchObject({ tenantId: 't-1', category: 'menu', contentType: 'image/png', sizeBytes: TINY_PNG.length });
    expect(record.category).toBe('menu');
    expect(record.url).toBe(`https://storage.test/${call.key}`);
    expect(record.id).toBe('file-1');
  });

  it('upload: нет файла → VALIDATION_ERROR, хранилище НЕ дёргается', async () => {
    reset();
    const service = makeService();
    await expect(service.upload('t-1', 'menu', undefined)).rejects.toThrowError(AppError);
    expect(mocks.storageCalls).toHaveLength(0);
  });

  it('upload: gif (вне whitelist) → FILE_TYPE_INVALID', async () => {
    reset();
    const service = makeService();
    const gif = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(8, 0)]);
    await expect(
      service.upload('t-1', 'banner', { buffer: gif, mimetype: 'image/gif', size: gif.length }),
    ).rejects.toMatchObject({ code: ErrorCode.FILE_TYPE_INVALID });
    expect(mocks.storageCalls).toHaveLength(0);
  });

  it('list: строки мапятся в записи (id/category/url/sizeBytes, ISO createdAt)', async () => {
    reset();
    mocks.selectRows = [
      {
        id: 'f-2',
        category: 'banner',
        key: 'tenant-t-1/banner/b.png',
        originalName: 'b.png',
        contentType: 'image/png',
        sizeBytes: 100,
        url: 'https://storage.test/tenant-t-1/banner/b.png',
        deletedAt: null,
        createdAt: new Date('2026-02-02T10:00:00Z'),
        updatedAt: new Date(),
        createdBy: null,
        tenantId: 't-1',
      },
    ];
    const service = makeService();
    const list = await service.list('t-1', 'banner');
    expect(list).toHaveLength(1);
    expect(list[0]).toEqual({
      id: 'f-2',
      category: 'banner',
      url: 'https://storage.test/tenant-t-1/banner/b.png',
      contentType: 'image/png',
      sizeBytes: 100,
      originalName: 'b.png',
      createdAt: '2026-02-02T10:00:00.000Z',
    });
  });

  it('getById: пусто → NOT_FOUND', async () => {
    reset();
    const service = makeService();
    await expect(service.getById('t-1', 'nope')).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  });

  it('resolveUrlInTx: живой файл → URL; own-транзакция НЕ открывается', async () => {
    reset();
    mocks.selectRows = [{ id: 'f-9', url: 'https://storage.test/tenant-t-1/menu/a.png' }];
    const service = makeService();
    // tx передаётся извне (транзакция меню-сервиса) — withTenantTx не вызывается.
    const url = await service.resolveUrlInTx(makeFakeTx() as never, 't-1', 'f-9');
    expect(url).toBe('https://storage.test/tenant-t-1/menu/a.png');
    expect(mocks.txCalls).toEqual([]);
  });

  it('resolveUrlInTx: нет/чужой/удалён → VALIDATION_ERROR {imageId}', async () => {
    reset();
    mocks.selectRows = [];
    const service = makeService();
    await expect(service.resolveUrlInTx(makeFakeTx() as never, 't-1', 'f-9')).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
      details: { imageId: 'f-9' },
    });
  });

  it('getUsage: сумма и счётчик живых файлов', async () => {
    reset();
    mocks.selectRows = [{ usedBytes: 250, fileCount: 3 }];
    const service = makeService();
    expect(await service.getUsage('t-1')).toEqual({ usedBytes: 250, fileCount: 3 });
  });

  it('softDelete: нет строки → NOT_FOUND, outbox НЕ пишется', async () => {
    reset();
    const service = makeService();
    await expect(service.softDelete('t-1', 'nope')).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    expect(mocks.inserted).toHaveLength(0);
  });

  it('softDelete: update + outbox file.deleted (payload.key) в той же транзакции', async () => {
    reset();
    mocks.updateRows = [{ key: 'tenant-t-1/menu/a.png' }];
    const service = makeService();
    await service.softDelete('t-1', 'file-1');
    // insert ровно один: outbox-событие (writeOutboxEvent → insert.values).
    expect(mocks.inserted).toHaveLength(1);
    expect(mocks.inserted[0]).toMatchObject({
      eventType: 'file.deleted',
      aggregateType: 'file',
      aggregateId: 'file-1',
      tenantId: 't-1',
      payload: { key: 'tenant-t-1/menu/a.png', tenantId: 't-1' },
    });
  });
});