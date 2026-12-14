/**
 * E2E: статистика 30d в платформенном списке тенантов (GET /platform/tenants).
 * Инфра: docker compose up -d postgres redis. Данные: seed (demo-shaurma).
 *
 * T1 — новые поля `ordersCount30d`/`revenue30d` присутствуют и считаются живьём:
 *       создание заказа увеличивает счётчик на 1, выручка — ровно на сумму заказа.
 * T2 — отменённый заказ не входит в статистику (count и revenue не растут).
 */
import { randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';

const API = '/api/v1';
const SLUG = 'demo-shaurma';

interface MenuResponse {
  data: Array<{ products: Array<{ id: string }> }>;
}

interface AuthResponse {
  data: { accessToken: string; user: { role: string } };
}

interface PlatformTenantRow {
  id: string;
  slug: string;
  ordersCount30d: number;
  revenue30d: string;
}

interface PlatformTenantsResponse {
  data: PlatformTenantRow[];
}

interface OrderResponse {
  data: { id: string; total: string; version: number };
}

let app: INestApplication;
let adminToken: string;
let staffToken: string;
let productId: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

/** Строка рублей "750.00" → целые копейки (без float, как в контракте денег). */
function toKopecks(value: string): number {
  const [rubles, cents] = value.split('.');
  return Number(rubles) * 100 + Number(cents);
}

async function demoRow(): Promise<PlatformTenantRow> {
  const res = await http()
    .get(`${API}/platform/tenants`)
    .query({ pageSize: 100 })
    .set('Authorization', `Bearer ${adminToken}`)
    .expect(200);
  const rows = (res.body as PlatformTenantsResponse).data;
  const row = rows.find((t) => t.slug === SLUG);
  expect(row, `тенант ${SLUG} в списке`).toBeDefined();
  return row!;
}

function createOrder(quantity: number): request.Agent {
  return http()
    .post(`${API}/orders`)
    .set('X-Tenant-Slug', SLUG)
    .set('Idempotency-Key', randomUUID())
    .send({ orderType: 'TAKEAWAY', items: [{ productId, quantity }] });
}

describe('статистика 30d в GET /platform/tenants (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
    await app.listen(0);

    const admin = await http().post(`${API}/auth/login`).send({ email: 'admin@platform.local', password: 'ChangeMe123!' });
    expect(admin.status).toBe(201);
    adminToken = (admin.body as AuthResponse).data.accessToken;
    expect((admin.body as AuthResponse).data.user.role).toBe('SUPER_ADMIN');

    const staff = await http().post(`${API}/auth/login`).send({ email: 'owner@demo.local', password: 'ChangeMe123!' });
    expect(staff.status).toBe(201);
    staffToken = (staff.body as AuthResponse).data.accessToken;

    const menuRes = await http().get(`${API}/menu`).set('X-Tenant-Slug', SLUG).expect(200);
    productId = (menuRes.body as MenuResponse).data[0]!.products[0]!.id;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('T1: создание заказа — счётчик +1, выручка ровно на сумму заказа', async () => {
    const before = await demoRow();
    expect(typeof before.ordersCount30d).toBe('number');
    expect(before.revenue30d).toMatch(/^\d+\.\d{2}$/);

    const created = await createOrder(2).expect(201);
    const order = (created.body as OrderResponse).data;

    const after = await demoRow();
    expect(after.ordersCount30d).toBe(before.ordersCount30d + 1);
    expect(toKopecks(after.revenue30d)).toBe(toKopecks(before.revenue30d) + toKopecks(order.total));
  });

  it('T2: отменённый заказ не увеличивает статистику', async () => {
    const before = await demoRow();

    // Количество 3 — сумма заведомо выше минимального заказа точки.
    const created = await createOrder(3).expect(201);
    const order = (created.body as OrderResponse).data;
    const mid = await demoRow();
    expect(mid.ordersCount30d).toBe(before.ordersCount30d + 1);

    // Отмена персоналом (staff-JWT, POST /orders/:id/cancel).
    const cancelled = await http()
      .post(`${API}/orders/${order.id}/cancel`)
      .set('X-Tenant-Slug', SLUG)
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ reason: 'e2e-статистика', version: order.version })
      .expect(201);
    expect((cancelled.body as { data: { status: string } }).data.status).toBe('CANCELLED');

    const after = await demoRow();
    expect(after.ordersCount30d).toBe(before.ordersCount30d);
    expect(toKopecks(after.revenue30d)).toBe(toKopecks(before.revenue30d));
  });
});