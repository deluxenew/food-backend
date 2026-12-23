/**
 * E2E: платформенное управление пользователями (B-SA1).
 * Инфра: docker compose up -d postgres redis. Данные: seed (demo-shaurma/costroma-grill).
 *
 * T1 — GET /platform/users: сид-пользователи, фильтры search/role/tenantId/isActive, мета пагинации.
 * T2 — PATCH role: понижение нового staff; SUPER_ADMIN/CUSTOMER не выдаются (422);
 *       своя роль (409); понижение последнего OWNER точки (409); нет пользователя (404).
 * T3 — PATCH status: деактивация гасит refresh-семью (refresh → 401); реактивация;
 *       себя (409); последнего OWNER (409).
 * T4 — POST /platform/tenants/:id/owner: тенант без owner → owner + temporaryPassword
 *       (вход по временному паролю); второй owner (409); занятый email (409 field=email);
 *       нет тенанта (404). Созданный тенант удаляется в afterAll.
 * T5 — POST /platform/staff/invite: кросс-тенантный инвайт → accept (публичный роут);
 *       нет тенанта (404); занятый email (409).
 * T6 — доступ: токен владельца точки → 403.
 */
import { randomUUID } from 'node:crypto';
import { eq, like, or } from 'drizzle-orm';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';
import { tenants } from '../../src/database/schema/public/tenants';
import { subscriptions } from '../../src/database/schema/public/subscriptions';
import { users } from '../../src/database/schema/public/users';
import { staffInvites } from '../../src/database/schema/public/staff-invites';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const PASSWORD = 'ChangeMe123!';

let app: INestApplication;
let adminToken: string;
let adminId: string;
let demoTenantId: string;
let ownerUserId: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function auth(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

function uniqueEmail(prefix: string): string {
  return `${prefix}-${randomUUID().replace(/-/g, '')}@example.com`;
}

async function login(email: string, password = PASSWORD): Promise<{ accessToken: string; refreshToken: string }> {
  const res = await http().post(`${API}/auth/login`).send({ email, password }).expect(201);
  return (res.body as { data: { accessToken: string; refreshToken: string } }).data;
}

/** Новый пользователь demo-shaurma через платформенный инвайт (сид не трогаем). */
async function createStaff(tenantId: string, role: 'STAFF' | 'MANAGER'): Promise<{ id: string; email: string }> {
  const email = uniqueEmail('platform-user');
  const invite = await http()
    .post(`${API}/platform/staff/invite`)
    .set(auth(adminToken))
    .send({ tenantId, role, email })
    .expect(201);
  const code = (invite.body as { data: { code: string } }).data.code;
  const accepted = await http()
    .post(`${API}/tenant/staff/accept`)
    .set('X-Tenant-Slug', SLUG)
    .send({ code, name: 'Пользователь Теста', password: 'NewStaff123!' })
    .expect(201);
  return { id: (accepted.body as { data: { id: string } }).data.id, email };
}

describe('платформенные пользователи (B-SA1, e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();

    adminToken = (await login('admin@platform.local')).accessToken;
    const me = await http().get(`${API}/auth/me`).set(auth(adminToken)).expect(200);
    adminId = (me.body as { data: { user: { id: string } } }).data.user.id;
  });

  afterAll(async () => {
    // Query-based очистка тенантов T4: ловит и leftover от упавших прогонов.
    // Порядок важен: users → tenants (CHECK «не-SUPER_ADMIN ⇒ tenantId NOT NULL»).
    try {
      const stale = await db.select({ id: tenants.id }).from(tenants).where(like(tenants.slug, 'e2e-owner-%'));
      for (const t of stale) {
        await db.delete(users).where(eq(users.tenantId, t.id));
        await db.delete(subscriptions).where(eq(subscriptions.tenantId, t.id));
        await db.delete(tenants).where(eq(tenants.id, t.id));
      }
    } catch {
      // Best-effort: лишний тенант в dev-БД не ломает идемпотентный seed.
    }
    // Query-based очистка пользователей, созданных инвайтами (T2/T3/T5), и их
    // инвайтов — ловит и leftover от упавших прогонов. staff_invites.invited_by
    // → SET NULL; refresh-tokens каскадно удаляются за пользователем.
    try {
      await db
        .delete(staffInvites)
        .where(or(like(staffInvites.email, 'platform-user-%'), like(staffInvites.email, 'platform-invite-%')));
      await db.delete(users).where(or(like(users.email, 'platform-user-%'), like(users.email, 'platform-invite-%')));
    } catch {
      // Best-effort.
    }
    await app?.close();
  });

  it('T1: список, фильтры и пагинация', async () => {
    const bySearch = await http()
      .get(`${API}/platform/users`)
      .query({ search: 'owner@demo.local' })
      .set(auth(adminToken))
      .expect(200);
    const searchBody = bySearch.body as { data: Array<{ id: string; email: string; role: string; tenantId: string; tenantSlug: string; isActive: boolean }>; meta: { total: number } };
    const owner = searchBody.data.find((u) => u.email === 'owner@demo.local');
    expect(owner, 'owner@demo.local в поиске').toBeDefined();
    expect(owner).toMatchObject({ role: 'TENANT_OWNER', tenantSlug: SLUG, isActive: true });
    expect(searchBody.meta.total).toBe(searchBody.data.length);
    demoTenantId = owner!.tenantId;
    ownerUserId = owner!.id;

    const byRole = await http()
      .get(`${API}/platform/users`)
      .query({ role: 'STAFF', pageSize: 100 })
      .set(auth(adminToken))
      .expect(200);
    const staffRows = (byRole.body as { data: Array<{ role: string }> }).data;
    expect(staffRows.every((u) => u.role === 'STAFF')).toBe(true);

    // STAFF проверяем через поиск, а не позицию страницы: между прогонами другие
    // спеки оставляют STAFF-пользователей, и staff@demo.local может выпасть из
    // первой страницы role=STAFF (pageSize=100,orderBy createdAt DESC).
    const bySearchStaff = await http()
      .get(`${API}/platform/users`)
      .query({ search: 'staff@demo.local' })
      .set(auth(adminToken))
      .expect(200);
    const staffSearch = (bySearchStaff.body as { data: Array<{ email: string; role: string }> }).data;
    expect(staffSearch.some((u) => u.email === 'staff@demo.local' && u.role === 'STAFF')).toBe(true);

    const byTenant = await http()
      .get(`${API}/platform/users`)
      .query({ tenantId: demoTenantId })
      .set(auth(adminToken))
      .expect(200);
    const tenantRows = (byTenant.body as { data: Array<{ tenantId: string }> }).data;
    expect(tenantRows.length).toBeGreaterThan(0);
    expect(tenantRows.every((u) => u.tenantId === demoTenantId)).toBe(true);

    const inactive = await http()
      .get(`${API}/platform/users`)
      .query({ isActive: 'false', pageSize: 100 })
      .set(auth(adminToken))
      .expect(200);
    const inactiveRows = (inactive.body as { data: Array<{ isActive: boolean }> }).data;
    expect(inactiveRows.every((u) => u.isActive === false)).toBe(true);

    const page = await http()
      .get(`${API}/platform/users`)
      .query({ page: 1, pageSize: 2 })
      .set(auth(adminToken))
      .expect(200);
    const pageBody = page.body as { data: unknown[]; meta: { page: number; pageSize: number; total: number } };
    expect(pageBody.data.length).toBeLessThanOrEqual(2);
    expect(pageBody.meta).toMatchObject({ page: 1, pageSize: 2 });
    expect(pageBody.meta.total).toBeGreaterThanOrEqual(pageBody.data.length);

    await http().get(`${API}/platform/users`).query({ role: 'NOPE' }).set(auth(adminToken)).expect(422);
    await http().get(`${API}/platform/users`).query({ tenantId: 'not-uuid' }).set(auth(adminToken)).expect(422);
  });

  it('T2: роль — смена, платформенные роли не выдаются, инварианты', async () => {
    const user = await createStaff(demoTenantId, 'STAFF');
    const promoted = await http()
      .patch(`${API}/platform/users/${user.id}/role`)
      .set(auth(adminToken))
      .send({ role: 'MANAGER' })
      .expect(200);
    expect((promoted.body as { data: { role: string } }).data.role).toBe('MANAGER');

    await http().patch(`${API}/platform/users/${user.id}/role`).set(auth(adminToken)).send({ role: 'SUPER_ADMIN' }).expect(422);
    await http().patch(`${API}/platform/users/${user.id}/role`).set(auth(adminToken)).send({ role: 'CUSTOMER' }).expect(422);
    await http().patch(`${API}/platform/users/${adminId}/role`).set(auth(adminToken)).send({ role: 'MANAGER' }).expect(409);
    // Последний OWNER demo-shaurma не понижается (инвариант, состояние не меняется).
    await http().patch(`${API}/platform/users/${ownerUserId}/role`).set(auth(adminToken)).send({ role: 'MANAGER' }).expect(409);
    await http().patch(`${API}/platform/users/${randomUUID()}/role`).set(auth(adminToken)).send({ role: 'MANAGER' }).expect(404);
  });

  it('T3: статус — деактивация гасит refresh-семью, инварианты', async () => {
    const user = await createStaff(demoTenantId, 'STAFF');
    const tokens = await login(user.email, 'NewStaff123!');

    const off = await http()
      .patch(`${API}/platform/users/${user.id}/status`)
      .set(auth(adminToken))
      .send({ isActive: false })
      .expect(200);
    expect((off.body as { data: { isActive: boolean } }).data.isActive).toBe(false);
    await http().post(`${API}/auth/refresh`).set('X-Requested-With', 'e2e').send({ refreshToken: tokens.refreshToken }).expect(401);

    const on = await http()
      .patch(`${API}/platform/users/${user.id}/status`)
      .set(auth(adminToken))
      .send({ isActive: true })
      .expect(200);
    expect((on.body as { data: { isActive: boolean } }).data.isActive).toBe(true);

    await http().patch(`${API}/platform/users/${adminId}/status`).set(auth(adminToken)).send({ isActive: false }).expect(409);
    await http().patch(`${API}/platform/users/${ownerUserId}/status`).set(auth(adminToken)).send({ isActive: false }).expect(409);
  });

  it('T4: owner тенанта — создание, temporaryPassword, инварианты', async () => {
    const slug = `e2e-owner-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const created = await http()
      .post(`${API}/platform/tenants`)
      .set(auth(adminToken))
      .send({ name: 'E2E Owner Test', slug })
      .expect(201);
    const createdBody = created.body as { data: { tenant: { id: string }; ownerUserId: string | null } };
    const tenantId = createdBody.data.tenant.id;
    expect(createdBody.data.ownerUserId).toBeNull();

    const email = uniqueEmail('platform-owner');
    const ownerRes = await http()
      .post(`${API}/platform/tenants/${tenantId}/owner`)
      .set(auth(adminToken))
      .send({ name: 'Новый Владелец', email })
      .expect(201);
    const ownerBody = ownerRes.body as { data: { user: { role: string; tenantSlug: string }; temporaryPassword: string | null } };
    expect(ownerBody.data.user).toMatchObject({ role: 'TENANT_OWNER', tenantSlug: slug });
    expect(ownerBody.data.temporaryPassword, 'пароль сгенерирован платформой').toBeTruthy();

    const ownerTokens = await login(email, ownerBody.data.temporaryPassword!);
    expect(ownerTokens.accessToken).toBeTruthy();

    await http()
      .post(`${API}/platform/tenants/${tenantId}/owner`)
      .set(auth(adminToken))
      .send({ name: 'Второй', email: uniqueEmail('platform-owner2') })
      .expect(409);
    const busy = await http()
      .post(`${API}/platform/tenants/${tenantId}/owner`)
      .set(auth(adminToken))
      .send({ name: 'Занятый', email: 'owner@demo.local' })
      .expect(409);
    expect((busy.body as { error: { details?: { field?: string } } }).error.details?.field).toBe('email');
    await http()
      .post(`${API}/platform/tenants/${randomUUID()}/owner`)
      .set(auth(adminToken))
      .send({ name: 'Нет тенанта', email: uniqueEmail('platform-owner3') })
      .expect(404);
  });

  it('T5: кросс-тенантный инвайт персонала', async () => {
    const email = uniqueEmail('platform-invite');
    const invite = await http()
      .post(`${API}/platform/staff/invite`)
      .set(auth(adminToken))
      .send({ tenantId: demoTenantId, role: 'MANAGER', email })
      .expect(201);
    expect((invite.body as { data: { role: string; expiresAt: string } }).data).toMatchObject({ role: 'MANAGER' });

    const code = (invite.body as { data: { code: string } }).data.code;
    const accepted = await http()
      .post(`${API}/tenant/staff/accept`)
      .set('X-Tenant-Slug', SLUG)
      .send({ code, name: 'Кросс-Менеджер', password: 'NewStaff123!' })
      .expect(201);
    expect((accepted.body as { data: { role: string } }).data.role).toBe('MANAGER');

    await http()
      .post(`${API}/platform/staff/invite`)
      .set(auth(adminToken))
      .send({ tenantId: randomUUID(), role: 'STAFF', email: uniqueEmail('platform-invite404') })
      .expect(404);
    await http()
      .post(`${API}/platform/staff/invite`)
      .set(auth(adminToken))
      .send({ tenantId: demoTenantId, role: 'STAFF', email: 'staff@demo.local' })
      .expect(409);
  });

  it('T6: доступ — у владельца точки платформенных роутов нет', async () => {
    const ownerTokens = await login('owner@demo.local');
    await http().get(`${API}/platform/users`).set(auth(ownerTokens.accessToken)).expect(403);
  });
});