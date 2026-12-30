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
import { AppModule } from '../../src/app.module';

const API = '/api/v1';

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
});
