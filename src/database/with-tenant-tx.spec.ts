/**
 * Юнит-тесты withTenantTx (M3): семантика релиза соединения из пула.
 * release(true) — ТОЛЬКО когда ROLLBACK не прошёл (соединение битое: таймаут
 * убил сессию); при живом соединении (в т.ч. после ошибки приложения) —
 * обычный возврат в пул. Внешние зависимости замоканы (db/pool) —
 * инфраструктура не нужна.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withTenantTx } from './with-tenant-tx';

interface FakeClient {
  /** Первая слово каждого SQL-вызова: BEGIN/SET/COMMIT/ROLLBACK. */
  statements: string[];
  query: ReturnType<typeof vi.fn>;
  release: ReturnType<typeof vi.fn>;
}

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  tenantRows: [] as Array<{ schemaName: string }>,
  client: null as FakeClient | null,
  rollbackThrows: false,
  commitThrows: false,
}));

vi.mock('./connection', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve(mocks.tenantRows),
        }),
      }),
    }),
  },
  pool: { connect: () => mocks.connect() },
  closeDatabase: vi.fn(),
}));

function makeClient(): FakeClient {
  const statements: string[] = [];
  return {
    statements,
    query: vi.fn(async (text: string) => {
      statements.push(text.trim().split(/\s+/)[0]!);
      const upper = text.trim().toUpperCase();
      if (upper.startsWith('ROLLBACK') && mocks.rollbackThrows) throw new Error('connection terminated unexpectedly');
      if (upper.startsWith('COMMIT') && mocks.commitThrows) throw new Error('commit failed');
    }),
    release: vi.fn(),
  };
}

describe('withTenantTx (юнит): релиз соединения', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tenantRows = [{ schemaName: 'tenant_test' }];
    mocks.client = makeClient();
    mocks.rollbackThrows = false;
    mocks.commitThrows = false;
    mocks.connect.mockImplementation(() => Promise.resolve(mocks.client));
  });

  it('успех: BEGIN → SET×3 → COMMIT; release без true (обычный возврат в пул)', async () => {
    const result = await withTenantTx('t1', async () => 'ok');
    expect(result).toBe('ok');
    expect(mocks.client!.statements).toEqual(['BEGIN', 'SET', 'SET', 'SET', 'COMMIT']);
    expect(mocks.client!.release).toHaveBeenCalledWith(undefined);
  });

  it('ошибка приложения при живом соединении: ROLLBACK прошёл → release без true', async () => {
    await expect(
      withTenantTx('t1', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(mocks.client!.statements).toEqual(['BEGIN', 'SET', 'SET', 'SET', 'ROLLBACK']);
    // Ключевое поведение M3: коннект исправен — возвращается в пул, а не уничтожается.
    expect(mocks.client!.release).toHaveBeenCalledWith(undefined);
  });

  it('ROLLBACK не прошёл (соединение битое): release(true) — коннект уничтожается', async () => {
    mocks.rollbackThrows = true;
    await expect(
      withTenantTx('t1', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(mocks.client!.release).toHaveBeenCalledWith(true);
  });

  it('COMMIT не прошёл, ROLLBACK прошёл: обычный release, ошибка наружу', async () => {
    mocks.commitThrows = true;
    await expect(withTenantTx('t1', async () => 'ok')).rejects.toThrow('commit failed');
    expect(mocks.client!.statements).toContain('ROLLBACK');
    expect(mocks.client!.release).toHaveBeenCalledWith(undefined);
  });

  it('тенант не найден: TENANT_NOT_FOUND, соединение не берётся', async () => {
    mocks.tenantRows = [];
    await expect(withTenantTx('t1', async () => 'ok')).rejects.toMatchObject({ code: 'TENANT_NOT_FOUND' });
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it('повреждённый schema_name: TENANT_NOT_FOUND, соединение не берётся', async () => {
    mocks.tenantRows = [{ schemaName: 'tenant_bad"; DROP TABLE x --' }];
    await expect(withTenantTx('t1', async () => 'ok')).rejects.toMatchObject({ code: 'TENANT_NOT_FOUND' });
    expect(mocks.connect).not.toHaveBeenCalled();
  });
});