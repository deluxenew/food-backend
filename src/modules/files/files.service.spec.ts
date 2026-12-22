/**
 * Юнит: FilesService — провайдер хранилища — in-memory fake, withTenantTx
 * замокан fake-tx (цепочки insert/select/update записывают вызовы).
 * Покрытие: upload (ключ tenant-<tid>/<category>/<uuid>.<ext>, запись реестра,
 * валидация assertImageFile до обращения к хранилищу, квота фаза 5:
 * STORAGE_QUOTA_EXCEEDED + удаление сироты из провайдера, outbox
 * storage.quota_warning при пересечении 90%, лимит 0 = отключён),
 * list (фильтр категории), getById (404), getUsage (сумма/счётчик),
 * softDelete (404; update + outbox file.deleted с ключом в payload).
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
  /** Погово-вызовные ответы fake-select (квота-тесты: settings → usage). */
  selectResponses: [] as Array<Array<Record<string, unknown>>>,
  /** Индекс текущего вызова select (при настроенных selectResponses). */
  selectCall: 0,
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
  /** Ответ select: по вызовам (selectResponses), иначе общий selectRows. */
  const nextRows = (): Array<Record<string, unknown>> => {
    if (mocks.selectResponses.length > 0) {
      const rows = mocks.selectResponses[mocks.selectCall] ?? [];
      mocks.selectCall += 1;
      return rows;
    }
    return mocks.selectRows;
  };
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
          orderBy: (_expr: unknown) => ({ limit: async () => nextRows() }),
          limit: async () => nextRows(),
          // Фаза 5: блокировка строки настроек при загрузке (FOR UPDATE).
          for: (_power: unknown) => ({ limit: async () => nextRows() }),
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
  mocks.selectResponses.length = 0;
  mocks.selectCall = 0;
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

  // Фаза 5: квота хранилища (tenant_settings.max_storage_bytes).
  it('upload: превышение квоты → STORAGE_QUOTA_EXCEEDED {usedBytes, maxBytes, attemptedBytes}; сирота удаляется из провайдера', async () => {
    reset();
    // settings (FOR UPDATE) → usage: 90 байт из 100; файл больше 10 байт → превышение.
    mocks.selectResponses = [[{ maxStorageBytes: 100 }], [{ usedBytes: '90' }]];
    const service = makeService();
    await expect(
      service.upload('t-1', 'menu', { buffer: TINY_PNG, mimetype: 'image/png', size: TINY_PNG.length }, 'photo.png'),
    ).rejects.toMatchObject({
      code: ErrorCode.STORAGE_QUOTA_EXCEEDED,
      details: { usedBytes: 90, maxBytes: 100, attemptedBytes: TINY_PNG.length },
    });
    // Объект загружен ДО проверки квоты — на провале транзакции удалён (без сирот).
    expect(mocks.objects.size).toBe(0);
    // В реестр ничего не записано (insert не состоялся).
    expect(mocks.inserted).toHaveLength(0);
  });

  it('upload: пересечение 90% квоты (снизу вверх) → outbox storage.quota_warning в той же транзакции', async () => {
    reset();
    // 850 из 1000 (85% < 90%); файл ~70 байт → ≥ 90% — переход порога вверх.
    mocks.selectResponses = [[{ maxStorageBytes: 1000 }], [{ usedBytes: '850' }]];
    const service = makeService();
    const record = await service.upload('t-1', 'menu', { buffer: TINY_PNG, mimetype: 'image/png', size: TINY_PNG.length }, 'photo.png');
    expect(record.id).toBe('file-1');
    // Два insert в одной транзакции: реестр files + outbox-предупреждение.
    expect(mocks.inserted).toHaveLength(2);
    expect(mocks.inserted[0]).toMatchObject({ category: 'menu', sizeBytes: TINY_PNG.length });
    expect(mocks.inserted[1]).toMatchObject({
      eventType: 'storage.quota_warning',
      aggregateType: 'storage',
      aggregateId: 't-1',
      tenantId: 't-1',
    });
    const payload = mocks.inserted[1]?.payload as { usedBytes: number; maxBytes: number; percent: number };
    expect(payload.usedBytes).toBe(850 + TINY_PNG.length);
    expect(payload.maxBytes).toBe(1000);
    expect(payload.percent).toBe(Math.floor(((850 + TINY_PNG.length) / 1000) * 100));
  });

  it('upload: предупреждение НЕ дублируется (уже ≥90% до загрузки, лимит не исчерпан)', async () => {
    reset();
    // 1900 из 2000 (95% — уже выше порога); файл проходит по лимиту, перехода нет.
    mocks.selectResponses = [[{ maxStorageBytes: 2000 }], [{ usedBytes: '1900' }]];
    const service = makeService();
    await service.upload('t-1', 'menu', { buffer: TINY_PNG, mimetype: 'image/png', size: TINY_PNG.length });
    // Только insert реестра; outbox-предупреждения нет.
    expect(mocks.inserted).toHaveLength(1);
    expect(mocks.inserted[0]).not.toHaveProperty('eventType');
  });

  it('upload: maxStorageBytes = 0 → квота отключена (загрузка проходит при любом usage)', async () => {
    reset();
    mocks.selectResponses = [[{ maxStorageBytes: 0 }], [{ usedBytes: '9999999999' }]];
    const service = makeService();
    const record = await service.upload('t-1', 'other', { buffer: TINY_PNG, mimetype: 'image/png', size: TINY_PNG.length });
    expect(record.id).toBe('file-1');
    // Лимит отключён → предупреждение 90% не пишется.
    expect(mocks.inserted).toHaveLength(1);
  });

  it('upload: строка настроек отсутствует → дефолтная квота 1 ГиБ (загрузка проходит)', async () => {
    reset();
    mocks.selectResponses = [[], [{ usedBytes: '0' }]];
    const service = makeService();
    const record = await service.upload('t-1', 'menu', { buffer: TINY_PNG, mimetype: 'image/png', size: TINY_PNG.length });
    expect(record.id).toBe('file-1');
  });
});