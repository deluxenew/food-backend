import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  UsersTenantsService,
  type AuthUserRef,
} from './users-tenants.service';
import type { UsersTenantsRepository } from './users-tenants.repository';

/** Юнит-матрица GET /users/me/tenants: список зависит от роли. */

const TENANT_DEMO = { id: 't-demo', slug: 'demo-shaurma', name: 'Demo Shaurma' };
const TENANT_GRILL = {
  id: 't-grill',
  slug: 'costroma-grill',
  name: 'Costroma Grill',
};
const ALL_TENANTS = [TENANT_DEMO, TENANT_GRILL];

function user(role: string, tenantId: string | null = 't-demo'): AuthUserRef {
  return { id: `u-${role.toLowerCase()}`, role, tenantId };
}

function makeService() {
  const listAllTenants = vi.fn(async () => ALL_TENANTS);
  const findTenantById = vi.fn(async (id: string) =>
    id === TENANT_DEMO.id ? TENANT_DEMO : id === TENANT_GRILL.id ? TENANT_GRILL : null,
  );
  const repo = {
    listAllTenants,
    findTenantById,
  } as unknown as UsersTenantsRepository;
  const service = new UsersTenantsService(repo);
  return { service, listAllTenants, findTenantById };
}

describe('UsersTenantsService.listForUser', () => {
  let ctx: ReturnType<typeof makeService>;

  beforeEach(() => {
    ctx = makeService();
  });

  it('SUPER_ADMIN → все тенанты с ролью SUPER_ADMIN, без запроса tenantId', async () => {
    const result = await ctx.service.listForUser(user('SUPER_ADMIN', null));

    expect(result).toHaveLength(2);
    expect(result.map((t) => t.slug)).toEqual(['demo-shaurma', 'costroma-grill']);
    expect(result.every((t) => t.role === 'SUPER_ADMIN')).toBe(true);
    expect(ctx.listAllTenants).toHaveBeenCalledTimes(1);
    expect(ctx.findTenantById).not.toHaveBeenCalled();
  });

  it.each([
    ['TENANT_OWNER', 'TENANT_OWNER'],
    ['MANAGER', 'MANAGER'],
    ['STAFF', 'STAFF'],
    ['COURIER', 'COURIER'],
  ])('%s → только своя точка с сохранением роли', async (role, expectedRole) => {
    const result = await ctx.service.listForUser(user(role));

    expect(result).toEqual([
      {
        id: TENANT_DEMO.id,
        slug: TENANT_DEMO.slug,
        name: TENANT_DEMO.name,
        role: expectedRole,
      },
    ]);
    expect(ctx.findTenantById).toHaveBeenCalledWith('t-demo');
    expect(ctx.listAllTenants).not.toHaveBeenCalled();
  });

  it('CUSTOMER → пустой список и без запросов к точкам', async () => {
    const result = await ctx.service.listForUser(user('CUSTOMER'));

    expect(result).toEqual([]);
    expect(ctx.listAllTenants).not.toHaveBeenCalled();
    expect(ctx.findTenantById).not.toHaveBeenCalled();
  });

  it('персонал без tenantId (аномалия данных) → [] и без запроса', async () => {
    const result = await ctx.service.listForUser(user('STAFF', null));

    expect(result).toEqual([]);
    expect(ctx.findTenantById).not.toHaveBeenCalled();
  });

  it('tenantId указывает на отсутствующую точку → []', async () => {
    const result = await ctx.service.listForUser(user('STAFF', 't-deleted'));

    expect(result).toEqual([]);
    expect(ctx.findTenantById).toHaveBeenCalledWith('t-deleted');
  });
});
