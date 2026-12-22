/**
 * Юнит: S6 — компенсационное удаление сироты при сбое регистрации
 * (TenantsService.registerOwner). provisionSchema/finalizeProvisioning
 * и db — in-memory фейки; реальная PostgreSQL не нужна.
 * Покрывает: успех без очистки; сбой провижининга/дефолтов → удаление
 * user+tenant+DROP SCHEMA (порядок: user раньше tenant — FK); ошибка
 * очистки не маскирует исходную; занятый слаг → 409 без мутаций.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

const dbMock = vi.hoisted(() => {
  const state = {
    inserted: [] as Array<Record<string, unknown>>,
    deleted: [] as string[],
    executed: [] as string[],
    deleteFails: false,
  };
  const db = {
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        insert: (_table: unknown) => ({
          values: (values: Record<string, unknown>) => ({
            returning: async () => {
              state.inserted.push(values);
              const row = { id: state.inserted.length === 1 ? 'tenant-1' : 'user-1', ...values };
              return [row];
            },
          }),
        }),
      };
      return fn(tx);
    },
    delete: (table: unknown) => ({
      where: async () => {
        if (state.deleteFails) throw new Error('delete failed');
        // Идентичность с реальными schema-объектами (тот же instance модуля).
        const { users, tenants } = await import('../../database/schema/public/index');
        state.deleted.push(table === users ? 'users' : table === tenants ? 'tenants' : 'unknown');
      },
    }),
    execute: async (query: unknown) => {
      // Сервис передаёт drizzle Sql-объект — рендерим через реальный dialect.
      const { sql } = new PgDialect().sqlToQuery(query as never);
      state.executed.push(sql);
    },
  };
  return { state, db };
});

const hooks = vi.hoisted(() => ({
  provisionImpl: null as null | (() => Promise<void>),
  finalizeImpl: null as null | (() => Promise<void>),
  provisionCalls: [] as string[],
  finalizeCalls: [] as Array<[string, string]>,
}));

vi.mock('../../database/connection', () => ({ db: dbMock.db, pool: { end: async () => {} } }));
vi.mock('../../database/tenant-schema.service', () => ({
  provisionSchema: async (schemaName: string) => {
    hooks.provisionCalls.push(schemaName);
    if (hooks.provisionImpl) return hooks.provisionImpl();
  },
}));
vi.mock('./tenant-defaults.service', async () => {
  const actual = await vi.importActual<typeof import('./tenant-defaults.service')>('./tenant-defaults.service');
  return {
    ...actual,
    finalizeProvisioning: async (tenantId: string, tenantName: string) => {
      hooks.finalizeCalls.push([tenantId, tenantName]);
      if (hooks.finalizeImpl) return hooks.finalizeImpl();
    },
  };
});
vi.mock('../../common/security/password', () => ({ hashPassword: async (p: string) => `hashed:${p}` }));

import { TenantsService } from './tenants.service';
import type { RegisterDto } from '../auth/dto/auth.dto';

const DTO: RegisterDto = {
  email: 'owner@e2e.test',
  password: 'Secret123!',
  name: 'Владелец',
  tenant: { name: 'Точка', slug: 'e2e-test' },
};

function makeService(): TenantsService {
  const repository = { findBySlug: async () => null };
  return new TenantsService(repository as never, {} as never);
}

beforeEach(() => {
  dbMock.state.inserted = [];
  dbMock.state.deleted = [];
  dbMock.state.executed = [];
  dbMock.state.deleteFails = false;
  hooks.provisionImpl = null;
  hooks.finalizeImpl = null;
  hooks.provisionCalls = [];
  hooks.finalizeCalls = [];
});

describe('TenantsService.registerOwner — компенсация сирот (S6)', () => {
  it('успех: провижининг + дефолты, очистка НЕ вызывается', async () => {
    const res = await makeService().registerOwner(DTO);

    expect(hooks.provisionCalls).toEqual(['tenant_e2e_test']);
    expect(hooks.finalizeCalls).toEqual([['tenant-1', 'Точка']]);
    expect(dbMock.state.deleted).toEqual([]);
    expect(dbMock.state.executed).toEqual([]);
    expect(res.tenant.id).toBe('tenant-1');
    expect(res.ownerUserId).toBe('user-1');
  });

  it('сбой provisionSchema → удаление user+tenant (user раньше tenant) + DROP SCHEMA', async () => {
    hooks.provisionImpl = async () => {
      throw new Error('provision boom');
    };

    await expect(makeService().registerOwner(DTO)).rejects.toThrow('provision boom');

    expect(hooks.finalizeCalls).toEqual([]);
    expect(dbMock.state.deleted).toEqual(['users', 'tenants']);
    expect(dbMock.state.executed).toHaveLength(1);
    expect(dbMock.state.executed[0]).toContain('DROP SCHEMA IF EXISTS');
    expect(dbMock.state.executed[0]).toContain('tenant_e2e_test');
  });

  it('сбой finalizeProvisioning → та же компенсация', async () => {
    hooks.finalizeImpl = async () => {
      throw new Error('finalize boom');
    };

    await expect(makeService().registerOwner(DTO)).rejects.toThrow('finalize boom');

    expect(hooks.provisionCalls).toEqual(['tenant_e2e_test']);
    expect(dbMock.state.deleted).toEqual(['users', 'tenants']);
    expect(dbMock.state.executed).toHaveLength(1);
  });

  it('ошибка самой очистки НЕ маскирует исходную ошибку провижининга', async () => {
    hooks.provisionImpl = async () => {
      throw new Error('provision boom');
    };
    dbMock.state.deleteFails = true;

    await expect(makeService().registerOwner(DTO)).rejects.toThrow('provision boom');
  });

  it('занятый слаг → 409 CONFLICT; транзакция и очистка не вызываются', async () => {
    const repository = { findBySlug: async () => ({ id: 'other', slug: DTO.tenant.slug }) };
    const service = new TenantsService(repository as never, {} as never);

    await expect(service.registerOwner(DTO)).rejects.toMatchObject({
      code: 'CONFLICT',
      httpStatus: 409,
    });

    expect(dbMock.state.inserted).toEqual([]);
    expect(hooks.provisionCalls).toEqual([]);
    expect(dbMock.state.deleted).toEqual([]);
  });
});
