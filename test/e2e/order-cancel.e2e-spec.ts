/**
 * E2E: R1.5a — отмена заказа клиентом (/orders/:id/cancel-by-customer).
 * Требует инфраструктуры: docker compose up -d postgres redis. Данные: seed.
 *
 * T1 — CUSTOMER: CREATED → cancel → CANCELLED, version+1, причина,
 *       история outbox (status_changed), повторная отмена → 409;
 * T2 — COOKING → 409; чужой заказ → 404; guest token → свой можно, чужой нет;
 * T3 — пустая причина → 422; несовпадение version → 409.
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
import { outboxEvents } from '../../src/database/schema/public/outbox-events';
import { withTenantTx } from '../../src/database/with-tenant-tx';
import { orders } from '../../src/database/schema/tenant/orders';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const PASSWORD = 'ChangeMe123!';

let app: INestApplication;
let demoTenantId: string;
let ownerToken: string;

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

function uniqueEmail(prefix: string): string {
  return `${prefix}-${randomUUID().replace(/-/g, '')}@example.com`;
}

async function registerClient(prefix: string): Promise<{ token: string; email: string; phone: string }> {
  const email = uniqueEmail(prefix);
  const phone = randomPhone();
  const res = await http()
    .post(`${API}/auth/customer-register?tenant=${SLUG}`)
    .send({ name: `${prefix} Клиент`, email, phone, password: PASSWORD })
    .expect(201);
  return { token: (res.body as { data: { accessToken: string } }).data.accessToken, email, phone };
}

async function productId(): Promise<string> {
  const menu = await http().get(`${API}/menu`).set('X-Tenant-Slug', SLUG).expect(200);
  return (menu.body as { data: Array<{ products: Array<{ id: string }> }> }).data[0]!.products[0]!.id;
}

async function createOrder(client: { token: string; phone: string }, pid: string) {
  const res = await http()
    .post(`${API}/orders`)
    .set('X-Tenant-Slug', SLUG)
    .set('Idempotency-Key', randomUUID())
    .send({ orderType: 'TAKEAWAY', customerName: 'Клиент', customerPhone: client.phone, items: [{ productId: pid, quantity: 3 }] });
  expect(res.status).toBe(201);
  return (res.body as { data: { id: string; version: number; status: string; customerAccessToken: string } }).data;
}

describe('R1.5a: отмена клиентом (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
    const [tenant] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, SLUG)).limit(1);
    demoTenantId = tenant!.id;
    ownerToken = (await http().post(`${API}/auth/login`).send({ email: 'owner@demo.local', password: PASSWORD }).expect(201))
      .body.data.accessToken;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('T1: CUSTOMER отменяет CREATED; version+1, причина, outbox; повтор → 409', async () => {
    const client = await registerClient('cancel-t1');
    const pid = await productId();
    const order = await createOrder(client, pid);

    const res = await http()
      .post(`${API}/orders/${order.id}/cancel-by-customer`)
      .set(auth(client.token))
      .send({ reason: 'Передумал' })
      .expect(201);
    const body = (res.body as { data: { status: string; version: number } }).data;
    expect(body).toMatchObject({ status: 'CANCELLED', version: order.version + 1 });

    await http()
      .post(`${API}/orders/${order.id}/cancel-by-customer`)
      .set(auth(client.token))
      .send({ reason: 'Ещё раз' })
      .expect(409);

    const logs = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.aggregateId, order.id), eq(outboxEvents.eventType, 'order.status_changed')));
    expect(logs.some((row) => (row.payload as { to?: string }).to === 'CANCELLED')).toBe(true);

    const rows = await withTenantTx(demoTenantId, async (tx) =>
      tx.select({ reason: orders.cancelReason, status: orders.status }).from(orders).where(eq(orders.id, order.id)).limit(1),
    );
    expect(rows[0]).toMatchObject({ status: 'CANCELLED', reason: 'Передумал' });
  });

  it('T2: COOKING → 409; чужой заказ → 404; guest token работает', async () => {
    const client = await registerClient('cancel-t2');
    const other = await registerClient('cancel-t2-other');
    const pid = await productId();
    const order = await createOrder(client, pid);

    await http()
      .post(`${API}/orders/${order.id}/cancel-by-customer`)
      .set(auth(other.token))
      .send({ reason: 'Чужой' })
      .expect(404);

    // Продвигаем до COOKING (staff), затем отмена клиентом запрещена.
    await http()
      .patch(`${API}/orders/${order.id}/status`)
      .set(auth(ownerToken))
      .send({ status: 'CONFIRMED', version: order.version })
      .expect(200);
    const afterConfirm = await http()
      .get(`${API}/orders/${order.id}?token=${encodeURIComponent(order.customerAccessToken)}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(200);
    const version = (afterConfirm.body as { data: { version: number } }).data.version;
    await http()
      .patch(`${API}/orders/${order.id}/status`)
      .set(auth(ownerToken))
      .send({ status: 'COOKING', version })
      .expect(200);
    await http()
      .post(`${API}/orders/${order.id}/cancel-by-customer`)
      .set(auth(client.token))
      .send({ reason: 'Поздно' })
      .expect(409);

    // Гостевой доступ по токену: свой заказ отменяет, чужой нет.
    const guestOrder = await createOrder(client, pid);
    await http()
      .post(`${API}/orders/${guestOrder.id}/cancel-by-customer?token=${encodeURIComponent(guestOrder.customerAccessToken)}`)
      .set('X-Tenant-Slug', SLUG)
      .send({ reason: 'Гость передумал' })
      .expect(201);
    await http()
      .post(`${API}/orders/${guestOrder.id}/cancel-by-customer?token=wrong-token`)
      .set('X-Tenant-Slug', SLUG)
      .send({ reason: 'Чужой' })
      .expect(404);
  });

  it('T3: пустая причина → 422; version conflict → 409', async () => {
    const client = await registerClient('cancel-t3');
    const pid = await productId();
    const order = await createOrder(client, pid);
    await http()
      .post(`${API}/orders/${order.id}/cancel-by-customer`)
      .set(auth(client.token))
      .send({ reason: '' })
      .expect(422);
    await http()
      .post(`${API}/orders/${order.id}/cancel-by-customer`)
      .set(auth(client.token))
      .send({ reason: 'Ок', version: order.version + 5 })
      .expect(409);
  });
});
