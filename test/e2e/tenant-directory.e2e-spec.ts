/**
 * E2E: публичный каталог точек GET /tenants.
 * Гость (без токена и без X-Tenant-Slug) получает активные точки,
 * поиск по адресу/названию/слагу и популярные по заказам 30d.
 */
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { sql } from 'drizzle-orm';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';
import { redis } from '../../src/database/redis';

const API = '/api/v1';

async function clearThrottleKeys(): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'throttle:*', 'COUNT', 500);
    cursor = next;
    if (keys.length > 0) await redis.del(keys);
  } while (cursor !== '0');
}

interface DirectoryEntry {
  id: string;
  slug: string;
  name: string;
  address: string | null;
  ordersCount30d: number;
  popular: boolean;
}

let app: INestApplication;

function http(): request.Agent {
  return request(app.getHttpServer());
}

describe('GET /tenants (e2e, публичный каталог)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
  });

  afterAll(async () => {
    await clearThrottleKeys().catch(() => undefined);
    await app?.close();
  });

  it('без авторизации возвращает каталог с demo-точками и полями', async () => {
    const res = await http().get(`${API}/tenants`).expect(200);
    const rows = (res.body as { data: DirectoryEntry[] }).data;

    expect(Array.isArray(rows)).toBe(true);
    const demo = rows.find((r) => r.slug === 'demo-shaurma');
    expect(demo).toBeDefined();
    expect(demo?.name).toBeTruthy();
    expect(demo?.address).toBe('ул. Ленина, 10');
    expect(typeof demo?.ordersCount30d).toBe('number');
    expect(typeof demo?.popular).toBe('boolean');
  });

  it('q=Кострома находит точку по адресу (кириллица в address)', async () => {
    const res = await http()
      .get(`${API}/tenants`)
      .query({ q: 'Кострома' })
      .expect(200);
    const rows = (res.body as { data: DirectoryEntry[] }).data;

    expect(rows).toHaveLength(1);
    expect(rows[0]?.slug).toBe('costroma-grill');
    expect(rows[0]?.address).toContain('Кострома');
  });

  it('q=demo находит по слагу/названию', async () => {
    const res = await http()
      .get(`${API}/tenants`)
      .query({ q: 'demo' })
      .expect(200);
    const rows = (res.body as { data: DirectoryEntry[] }).data;
    expect(rows.some((r) => r.slug === 'demo-shaurma')).toBe(true);
  });

  it('q=несуществующее → пустой массив', async () => {
    const res = await http()
      .get(`${API}/tenants`)
      .query({ q: 'zzz-no-such-point-zzz' })
      .expect(200);
    const rows = (res.body as { data: DirectoryEntry[] }).data;
    expect(rows).toEqual([]);
  });

  it('popular=true → 200 и список, отсортированный по заказам (без ошибок статистики)', async () => {
    const res = await http()
      .get(`${API}/tenants`)
      .query({ popular: 'true' })
      .expect(200);
    const rows = (res.body as { data: DirectoryEntry[] }).data;

    expect(rows.length).toBeGreaterThan(0);
    const counts = rows.map((r) => r.ordersCount30d);
    const sorted = [...counts].sort((a, b) => b - a);
    expect(counts).toEqual(sorted);
  });

  it('некорректный limit → 422', async () => {
    await http()
      .get(`${API}/tenants`)
      .query({ limit: '999' })
      .expect(422);
  });

  it('белый список полей: нет settings/контактов/подписок', async () => {
    const res = await http().get(`${API}/tenants`).expect(200);
    const rows = (res.body as { data: Record<string, unknown>[] }).data;
    expect(rows.length).toBeGreaterThan(0);
    const allowed = new Set([
      'id',
      'slug',
      'name',
      'address',
      'ordersCount30d',
      'popular',
      'logoUrl',
    ]);
    for (const row of rows) {
      for (const key of Object.keys(row)) {
        expect(allowed.has(key)).toBe(true);
      }
      expect(row).not.toHaveProperty('settings');
      expect(row).not.toHaveProperty('phone');
      expect(row).not.toHaveProperty('email');
      expect(row).not.toHaveProperty('plan');
      expect(row).not.toHaveProperty('tenantId');
    }
  });

  it('пагинация: limit=1 и offset=1 возвращают разные точки', async () => {
    const first = await http()
      .get(`${API}/tenants`)
      .query({ limit: '1', offset: '0' })
      .expect(200);
    const second = await http()
      .get(`${API}/tenants`)
      .query({ limit: '1', offset: '1' })
      .expect(200);

    const a = (first.body as { data: DirectoryEntry[] }).data;
    const b = (second.body as { data: DirectoryEntry[] }).data;
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0]?.id).not.toBe(b[0]?.id);
  });

  it('SUSPENDED-точка не попадает в публичную выдачу', async () => {
    const slug = `e2e-suspended-dir-${Date.now()}`;
    const schema = `tenant_e2e_suspended_${Date.now()}`;
    await db.execute(
      sql`INSERT INTO tenants (slug, schema_name, name, status)
          VALUES (${slug}, ${schema}, 'E2E Suspended', 'SUSPENDED')`,
    );
    try {
      const res = await http().get(`${API}/tenants`).expect(200);
      const rows = (res.body as { data: DirectoryEntry[] }).data;
      expect(rows.some((r) => r.slug === slug)).toBe(false);
    } finally {
      await db.execute(sql`DELETE FROM tenants WHERE slug = ${slug}`);
    }
  });

  // ВАЖНО: этот тест — последний: он исчерпывает throttle-квоту роута (30/мин).
  it('превышение лимита запросов каталога → 429 RATE_LIMITED', async () => {
    await clearThrottleKeys();
    let blockedStatus: number | null = null;
    let blockedCode: string | null = null;

    // 30 — лимит роута; шлём 32 запроса, чтобы гарантировать блокировку.
    for (let i = 0; i < 32; i += 1) {
      const res = await http().get(`${API}/tenants`);
      if (res.status === 429) {
        blockedStatus = res.status;
        blockedCode = (res.body as { error?: { code: string } }).error?.code ?? null;
        break;
      }
    }

    expect(blockedStatus).toBe(429);
    expect(blockedCode).toBe('RATE_LIMITED');
  });
});
