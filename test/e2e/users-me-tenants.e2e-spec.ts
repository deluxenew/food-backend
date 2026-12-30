/**
 * E2E: GET /users/me/tenants — список точек текущего пользователя.
 * - аноним → 401 (глобальный JwtAuthGuard);
 * - OWNER/STAFF/COURIER получают свою точку с ролью;
 * - SUPER_ADMIN — все сидовые тенанты.
 *
 * Инфраструктура: postgres/redis + идемпотентные миграции/сид (globalSetup).
 */
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';

const API = '/api/v1';
const PASSWORD = 'ChangeMe123!';

interface TenantEntry {
  id: string;
  slug: string;
  name: string;
  role: string;
}

let app: INestApplication;

function http(): request.Agent {
  return request(app.getHttpServer());
}

async function login(email: string): Promise<string> {
  const res = await http()
    .post(`${API}/auth/login`)
    .send({ email, password: PASSWORD })
    .expect(201);
  return (res.body as { data: { accessToken: string } }).data.accessToken;
}

function getMyTenants(token: string): request.Test {
  return http()
    .get(`${API}/users/me/tenants`)
    .set('Authorization', `Bearer ${token}`);
}

describe('GET /users/me/tenants (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('без токена → 401 UNAUTHORIZED', async () => {
    const res = await http().get(`${API}/users/me/tenants`).expect(401);
    expect((res.body as { error?: { code: string } }).error?.code).toBe('UNAUTHORIZED');
  });

  it('OWNER → единственная точка demo-shaurma с ролью TENANT_OWNER', async () => {
    const token = await login('owner@demo.local');
    const res = await getMyTenants(token).expect(200);
    const rows = (res.body as { data: TenantEntry[] }).data;

    expect(Array.isArray(rows)).toBe(true);
    const mine = rows.find((row) => row.slug === 'demo-shaurma');
    expect(mine).toBeDefined();
    expect(mine?.role).toBe('TENANT_OWNER');
    expect(mine?.id).toEqual(expect.any(String));
    expect(mine?.name.length).toBeGreaterThan(0);
    // В текущей схеме у owner ровно одна точка.
    expect(rows).toHaveLength(1);
  });

  it.each([
    ['staff@demo.local', 'STAFF'],
    ['courier@demo.local', 'COURIER'],
  ])('%s → точка demo-shaurma с ролью %s', async (email, role) => {
    const token = await login(email);
    const res = await getMyTenants(token).expect(200);
    const rows = (res.body as { data: TenantEntry[] }).data;

    expect(rows).toHaveLength(1);
    expect(rows[0]?.slug).toBe('demo-shaurma');
    expect(rows[0]?.role).toBe(role);
  });

  it('SUPER_ADMIN → все тенанты платформы с ролью SUPER_ADMIN', async () => {
    const token = await login('admin@platform.local');
    const res = await getMyTenants(token).expect(200);
    const rows = (res.body as { data: TenantEntry[] }).data;

    const slugs = rows.map((row) => row.slug);
    expect(slugs).toContain('demo-shaurma');
    expect(slugs).toContain('costroma-grill');
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows.every((row) => row.role === 'SUPER_ADMIN')).toBe(true);
    for (const row of rows) {
      expect(row.id).toEqual(expect.any(String));
      expect(typeof row.name).toBe('string');
    }
  });
});
