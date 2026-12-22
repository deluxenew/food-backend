/**
 * E2E: S2 — доступ к платежам (ownership-proof + race идемпотентности).
 * Требует инфраструктуры: docker compose up -d postgres redis. Данные: seed.
 *
 * T1 — гость: POST /payments со своим ?token= → 201; без токена → 403;
 *      с чужим токеном → 403 (заказ чужого гостя); GET /payments/:id —
 *      свой токен → 200, чужой → 403.
 * T2 — персонал (JWT) создаёт CASH-платёж по любому заказу → 201.
 * T3 — идемпотентность: тот же Idempotency-Key → тот же интент (id совпадает);
 *      другой ключ → другой интент; T3b — чужой ключ → 403 (ownership до возврата).
 * T4 — webhook с валидной подписью mock-провайдера помечает платёж PAID;
 *      подпись не совпадает → 401.
 */
import { randomInt, randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';
import { tenants } from '../../src/database/schema/public/tenants';
import { eq } from 'drizzle-orm';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const PASSWORD = 'ChangeMe123!';

let app: INestApplication;
let ownerToken: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function tenantHeader(): { 'X-Tenant-Slug': string } {
  return { 'X-Tenant-Slug': SLUG };
}

function randomPhone(): string {
  let digits = '';
  for (let i = 0; i < 10; i++) digits += String(randomInt(0, 10));
  return `+7${digits}`;
}

async function productId(): Promise<string> {
  const menu = await http().get(`${API}/menu`).set(tenantHeader()).expect(200);
  return (menu.body as { data: Array<{ products: Array<{ id: string }> }> }).data[0]!.products[0]!.id;
}

/** Гостевой заказ (как checkout витрины): POST /orders → customerAccessToken. */
async function createGuestOrder(pid: string): Promise<{ id: string; token: string }> {
  const res = await http()
    .post(`${API}/orders`)
    .set(tenantHeader())
    .set('Idempotency-Key', randomUUID())
    .send({ orderType: 'TAKEAWAY', customerName: 'Гость', customerPhone: randomPhone(), items: [{ productId: pid, quantity: 3 }] });
  expect(res.status).toBe(201);
  const data = (res.body as { data: { id: string; customerAccessToken: string } }).data;
  return { id: data.id, token: data.customerAccessToken };
}

describe('S2: доступ к платежам (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
    await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, SLUG)).limit(1);
    ownerToken = (await http().post(`${API}/auth/login`).send({ email: 'owner@demo.local', password: PASSWORD }).expect(201))
      .body.data.accessToken;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('T1: гость платит только по СВОЕМУ заказу (?token=); без/чужой токен → 403', async () => {
    const pid = await productId();
    const mine = await createGuestOrder(pid);
    const other = await createGuestOrder(pid);

    // Свой токен → 201.
    const ok = await http()
      .post(`${API}/payments?token=${mine.token}`)
      .set(tenantHeader())
      .send({ orderId: mine.id, method: 'ONLINE', provider: 'mock' })
      .expect(201);
    const paymentId = (ok.body as { data: { id: string } }).data.id;

    // Без токена → 403.
    await http()
      .post(`${API}/payments`)
      .set(tenantHeader())
      .send({ orderId: mine.id, method: 'ONLINE', provider: 'mock' })
      .expect(403);

    // Чужой токен (свой заказ, но токен другого гостя) → 403.
    await http()
      .post(`${API}/payments?token=${other.token}`)
      .set(tenantHeader())
      .send({ orderId: mine.id, method: 'ONLINE', provider: 'mock' })
      .expect(403);

    // GET свой токен → 200; чужой → 403; без токена → 403.
    await http().get(`${API}/payments/${paymentId}?token=${mine.token}`).set(tenantHeader()).expect(200);
    await http().get(`${API}/payments/${paymentId}?token=${other.token}`).set(tenantHeader()).expect(403);
    await http().get(`${API}/payments/${paymentId}`).set(tenantHeader()).expect(403);
  });

  it('T2: персонал (JWT) создаёт CASH-платёж по любому заказу', async () => {
    const pid = await productId();
    const order = await createGuestOrder(pid);
    const res = await http()
      .post(`${API}/payments`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set(tenantHeader())
      .send({ orderId: order.id, method: 'CASH' })
      .expect(201);
    expect((res.body as { data: { status: string } }).data.status).toBe('PENDING');
  });

  it('T3: идемпотентность — тот же Idempotency-Key → тот же интент', async () => {
    const pid = await productId();
    const order = await createGuestOrder(pid);
    const key = randomUUID();

    const first = await http()
      .post(`${API}/payments?token=${order.token}`)
      .set(tenantHeader())
      .set('Idempotency-Key', key)
      .send({ orderId: order.id, method: 'ONLINE', provider: 'mock' })
      .expect(201);
    const second = await http()
      .post(`${API}/payments?token=${order.token}`)
      .set(tenantHeader())
      .set('Idempotency-Key', key)
      .send({ orderId: order.id, method: 'ONLINE', provider: 'mock' })
      .expect(201);

    expect((second.body as { data: { id: string } }).data.id).toBe((first.body as { data: { id: string } }).data.id);

    // Другой ключ — другой интент (не тот же платёж).
    const other = await http()
      .post(`${API}/payments?token=${order.token}`)
      .set(tenantHeader())
      .set('Idempotency-Key', randomUUID())
      .send({ orderId: order.id, method: 'ONLINE', provider: 'mock' })
      .expect(201);
    expect((other.body as { data: { id: string } }).data.id).not.toBe((first.body as { data: { id: string } }).data.id);
  });

  it('T3b: чужой Idempotency-Key не раскрывает чужой интент (ownership до возврата)', async () => {
    const pid = await productId();
    const victim = await createGuestOrder(pid);
    const attacker = await createGuestOrder(pid);
    const key = randomUUID();

    // Жертва создаёт интент со своим ключом.
    const created = await http()
      .post(`${API}/payments?token=${victim.token}`)
      .set(tenantHeader())
      .set('Idempotency-Key', key)
      .send({ orderId: victim.id, method: 'ONLINE', provider: 'mock' })
      .expect(201);

    // Атакующий со СВОИМ заказом/токеном, но чужим ключом → 403, не интент жертвы.
    await http()
      .post(`${API}/payments?token=${attacker.token}`)
      .set(tenantHeader())
      .set('Idempotency-Key', key)
      .send({ orderId: attacker.id, method: 'ONLINE', provider: 'mock' })
      .expect(403);

    // Без токена (аноним) с чужим ключом → 403.
    await http()
      .post(`${API}/payments`)
      .set(tenantHeader())
      .set('Idempotency-Key', key)
      .send({ orderId: attacker.id, method: 'ONLINE', provider: 'mock' })
      .expect(403);

    // Владелец по-прежнему получает тот же интент (идемпотентность не сломана).
    const replay = await http()
      .post(`${API}/payments?token=${victim.token}`)
      .set(tenantHeader())
      .set('Idempotency-Key', key)
      .send({ orderId: victim.id, method: 'ONLINE', provider: 'mock' })
      .expect(201);
    expect((replay.body as { data: { id: string } }).data.id).toBe((created.body as { data: { id: string } }).data.id);
  });

  it('T4: webhook mock — валидная подпись → PAID; битая подпись → 401', async () => {
    const pid = await productId();
    const order = await createGuestOrder(pid);
    const created = await http()
      .post(`${API}/payments?token=${order.token}`)
      .set(tenantHeader())
      .send({ orderId: order.id, method: 'ONLINE', provider: 'mock' })
      .expect(201);
    const providerPaymentId = (created.body as { data: { providerPaymentId: string } }).data.providerPaymentId;

    const { signWebhook } = await import('../../src/modules/payments/providers/payment-provider');
    const payload = JSON.stringify({ providerPaymentId, status: 'succeeded' });
    const signature = signWebhook(Buffer.from(payload, 'utf8'));

    const ok = await http()
      .post(`${API}/payments/webhooks/mock`)
      .set('Content-Type', 'application/json')
      .set('x-mock-signature', signature)
      .send(payload)
      .expect(201);
    expect((ok.body as { data: { status: string } }).data.status).toBe('PAID');

    await http()
      .post(`${API}/payments/webhooks/mock`)
      .set('Content-Type', 'application/json')
      .set('x-mock-signature', 'deadbeef')
      .send(payload)
      .expect(401);
  });
});
