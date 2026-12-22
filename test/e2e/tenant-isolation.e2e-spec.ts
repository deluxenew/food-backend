/**
 * E2E: изоляция тенантов через реальный HTTP-стек (Nest + Postgres + Redis).
 * Требует поднятой инфраструктуры: docker compose up -d postgres redis.
 * Данные: seed (demo-shaurma, costroma-grill, пользователи ChangeMe123!).
 */
import { randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';

const API = '/api/v1';
const PASSWORD = 'ChangeMe123!';

interface MenuResponse {
  data: Array<{ id: string; name: string; products: Array<{ id: string; name: string }> }>;
}

interface OrderResponse {
  data: {
    id: string;
    orderNumber: number;
    status: string;
    total: string;
    customerAccessToken?: string;
  };
}

interface LoginResponse {
  // S3: refresh-токен не возвращается в теле — только httpOnly-cookie.
  data: { accessToken: string; user: { role: string } };
}

let app: INestApplication;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  // Зеркалим bootstrap из main.ts (префикс, версионирование, rawBody).
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = buf;
      },
    }),
  );
  await app.init();
  await app.listen(0);
});

afterAll(async () => {
  await app?.close();
});

function http(): request.Agent {
  return request(app.getHttpServer());
}

async function login(email: string): Promise<string> {
  const res = await http().post(`${API}/auth/login`).send({ email, password: PASSWORD }).expect(201);
  return (res.body as LoginResponse).data.accessToken;
}

describe('изоляция тенантов (e2e)', () => {
  let demoProductId: string;
  let demoOrderId: string;
  let demoToken: string;

  it('публичное меню demo-shaurma доступно без авторизации', async () => {
    const res = await http().get(`${API}/menu`).set('X-Tenant-Slug', 'demo-shaurma').expect(200);
    const body = res.body as MenuResponse;
    expect(body.data.length).toBeGreaterThan(0);
    const products = body.data.flatMap((cat) => cat.products);
    expect(products.length).toBeGreaterThanOrEqual(12);
    demoProductId = products[0]!.id;
  });

  it('создание заказа в demo-shaurma (гость, Idempotency-Key)', async () => {
    const res = await http()
      .post(`${API}/orders`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Idempotency-Key', randomUUID())
      // quantity=2: сумма 500.00 ≥ minOrder точки (300.00 в сее).
      .send({ orderType: 'TAKEAWAY', items: [{ productId: demoProductId, quantity: 2 }] })
      .expect(201);
    const body = res.body as OrderResponse;
    expect(body.data.id).toBeTruthy();
    expect(body.data.customerAccessToken).toBeTruthy();
    expect(body.data.total).toMatch(/^\d+\.\d{2}$/);
    demoOrderId = body.data.id;
    demoToken = body.data.customerAccessToken!;
  });

  it('чужой тенант не видит заказ demo-shaurma → 404', async () => {
    await http().get(`${API}/orders/${demoOrderId}`).set('X-Tenant-Slug', 'costroma-grill').expect(404);
  });

  it('гостевой доступ к заказу по customerAccessToken', async () => {
    const res = await http()
      .get(`${API}/orders/${demoOrderId}`)
      .query({ token: demoToken })
      .set('X-Tenant-Slug', 'demo-shaurma')
      .expect(200);
    expect((res.body as OrderResponse).data.id).toBe(demoOrderId);
  });

  it('заказ без токена и без JWT → 403', async () => {
    await http().get(`${API}/orders/${demoOrderId}`).set('X-Tenant-Slug', 'demo-shaurma').expect(403);
  });

  it('владелец demo видит только заказы demo-shaurma', async () => {
    const token = await login('owner@demo.local');
    const res = await http()
      .get(`${API}/orders`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .expect(200);
    const body = res.body as { data: Array<{ id: string }> };
    expect(body.data.some((o) => o.id === demoOrderId)).toBe(true);
  });

  it('владелец demo + чужой X-Tenant-Slug → 403 (membership guard)', async () => {
    const token = await login('owner@demo.local');
    const res = await http()
      .get(`${API}/orders`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Slug', 'costroma-grill')
      .expect(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('владелец costroma видит только заказы costroma-grill', async () => {
    const token = await login('owner@costroma.local');
    const res = await http()
      .get(`${API}/orders`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Slug', 'costroma-grill')
      .expect(200);
    const body = res.body as { data: Array<{ id: string }> };
    expect(body.data.every((o) => o.id !== demoOrderId)).toBe(true);
  });

  it('продукт чужого тенанта нельзя заказать в своём → 400/404', async () => {
    // Продукт из меню costroma-grill не существует в схеме demo-shaurma.
    const menuRes = await http().get(`${API}/menu`).set('X-Tenant-Slug', 'costroma-grill').expect(200);
    const foreignProduct = (menuRes.body as MenuResponse).data[0]!.products[0]!.id;
    const res = await http()
      .post(`${API}/orders`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Idempotency-Key', randomUUID())
      .send({ orderType: 'TAKEAWAY', items: [{ productId: foreignProduct, quantity: 1 }] });
    // Продукт чужого тенанта отсутствует в схеме demo → ORDER_NOT_AVAILABLE (422)
    // либо NOT_FOUND (404); главное — не 201.
    expect([400, 404, 422]).toContain(res.status);
  });
});