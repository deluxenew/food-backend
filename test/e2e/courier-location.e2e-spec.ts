/**
 * E2E: R1.1c — живая геопозиция курьера.
 * Требует инфраструктуры: docker compose up -d postgres redis. Данные: seed.
 *
 * T1 — курьер публикует точку по своему активному назначению; клиент читает
 *       её по guest-токену (чужой токен → 404);
 * T2 — до назначения → 404; после DELIVERED → 409;
 * T3 — невалидные координаты → 422; не-COURIER → 403.
 */
import { randomInt, randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';
import { tenants } from '../../src/database/schema/public/tenants';
import { users } from '../../src/database/schema/public/users';
import { couriers } from '../../src/database/schema/tenant/couriers';
import { deliveryOrders } from '../../src/database/schema/tenant/delivery-orders';
import { withTenantTx } from '../../src/database/with-tenant-tx';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const PASSWORD = 'ChangeMe123!';

let app: INestApplication;
let tenantId: string;
let ownerToken: string;
let courierToken: string;
let courierId: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function auth(token: string) {
  return { Authorization: `Bearer ${token}`, 'X-Tenant-Slug': SLUG };
}

function randomPhone(): string {
  let digits = '';
  for (let i = 0; i < 10; i++) digits += String(randomInt(0, 10));
  return `+7${digits}`;
}

async function login(email: string): Promise<string> {
  const res = await http().post(`${API}/auth/login`).send({ email, password: PASSWORD }).expect(201);
  return (res.body as { data: { accessToken: string } }).data.accessToken;
}

async function createDeliveryOrder(): Promise<{ id: string; token: string }> {
  const res = await http()
    .post(`${API}/orders`)
    .set('X-Tenant-Slug', SLUG)
    .set('Idempotency-Key', randomUUID())
    .send({
      orderType: 'DELIVERY',
      customerPhone: randomPhone(),
      deliveryAddress: { lat: 55.75, lon: 37.6, text: 'ул. Геопозиции, 1' },
      items: [{ productId: (await productId()), quantity: 2 }],
    })
    .expect(201);
  const data = (res.body as { data: { id: string; customerAccessToken: string } }).data;
  return { id: data.id, token: data.customerAccessToken };
}

async function productId(): Promise<string> {
  const menu = await http().get(`${API}/menu`).set('X-Tenant-Slug', SLUG).expect(200);
  return (menu.body as { data: Array<{ products: Array<{ id: string }> }> }).data[0]!.products[0]!.id;
}

async function deliveryIdFor(orderId: string): Promise<string> {
  const rows = await withTenantTx(tenantId, async (tx) =>
    tx.select({ id: deliveryOrders.id }).from(deliveryOrders).where(eq(deliveryOrders.orderId, orderId)).limit(1),
  );
  if (!rows[0]) throw new Error('delivery не создан');
  return rows[0].id;
}

async function assign(deliveryId: string): Promise<void> {
  await http().post(`${API}/tenant/delivery/${deliveryId}/assign`).set(auth(ownerToken)).send({ courierId }).expect(201);
}

describe('R1.1c: геопозиция курьера (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();

    const [tenant] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, SLUG)).limit(1);
    tenantId = tenant!.id;
    ownerToken = await login('owner@demo.local');
    courierToken = await login('courier@demo.local');
    const [user] = await db.select({ id: users.id }).from(users).where(and(eq(users.email, 'courier@demo.local'), eq(users.tenantId, tenantId))).limit(1);
    const [courier] = await withTenantTx(tenantId, async (tx) =>
      tx.select({ id: couriers.id }).from(couriers).where(eq(couriers.userId, user!.id)).limit(1),
    );
    courierId = courier!.id;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('T1: публикация владельцем и чтение по токену; чужой токен → 404', async () => {
    const order = await createDeliveryOrder();
    const deliveryId = await deliveryIdFor(order.id);
    await assign(deliveryId);

    const published = await http()
      .post(`${API}/courier/delivery/${deliveryId}/location`)
      .set(auth(courierToken))
      .send({ lat: 55.751, lon: 37.601 })
      .expect(201);
    expect((published.body as { data: { orderId: string; lat: number } }).data).toMatchObject({
      orderId: order.id,
      lat: 55.751,
    });

    const location = await http()
      .get(`${API}/tenant/orders/${order.id}/courier-location?token=${encodeURIComponent(order.token)}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(200);
    expect((location.body as { data: { lat: number; lon: number } }).data).toMatchObject({ lat: 55.751, lon: 37.601 });

    await http()
      .get(`${API}/tenant/orders/${order.id}/courier-location?token=wrong`)
      .set('X-Tenant-Slug', SLUG)
      .expect(404);
  });

  it('T2: до назначения → 404; после DELIVERED → 409', async () => {
    const order = await createDeliveryOrder();
    const deliveryId = await deliveryIdFor(order.id);

    await http()
      .post(`${API}/courier/delivery/${deliveryId}/location`)
      .set(auth(courierToken))
      .send({ lat: 55.75, lon: 37.6 })
      .expect(404);

    await assign(deliveryId);
    for (const status of ['PICKED_UP', 'DELIVERING', 'DELIVERED']) {
      await http()
        .patch(`${API}/tenant/delivery/${deliveryId}/status`)
        .set(auth(ownerToken))
        .send({ status })
        .expect(200);
    }
    await http()
      .post(`${API}/courier/delivery/${deliveryId}/location`)
      .set(auth(courierToken))
      .send({ lat: 55.75, lon: 37.6 })
      .expect(409);
  });

  it('T3: невалидные координаты → 422; не-COURIER → 403', async () => {
    const order = await createDeliveryOrder();
    const deliveryId = await deliveryIdFor(order.id);
    await assign(deliveryId);

    await http()
      .post(`${API}/courier/delivery/${deliveryId}/location`)
      .set(auth(courierToken))
      .send({ lat: 99, lon: 37.6 })
      .expect(422);

    await http()
      .post(`${API}/courier/delivery/${deliveryId}/location`)
      .set(auth(ownerToken))
      .send({ lat: 55.75, lon: 37.6 })
      .expect(403);
  });
});
