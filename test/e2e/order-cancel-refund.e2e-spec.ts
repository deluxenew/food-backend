/**
 * E2E: T04/T05 — отмена заказа закрывает платёж и доставку.
 * Требует инфраструктуры: docker compose up -d postgres redis. Данные: seed.
 *
 * T04:
 * T1 — заказ + PAID-платёж (mock-webhook), стафф-отмена → в outbox ровно ОДИН
 *      refund.requested по этому платежу; повторная отмена → 409, без дубля.
 * T2 — PENDING-путь не регрессировал: отмена с PENDING-платежом → платёж FAILED,
 *      refund.requested нет.
 * T05:
 * T3 — клиент отменяет заказ с WAITING-доставкой и PENDING-платежом → оба
 *      закрыты (CANCELLED/FAILED); доска доставок не содержит отменённую.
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
import { payments } from '../../src/database/schema/tenant/payments';
import { deliveryOrders } from '../../src/database/schema/tenant/delivery-orders';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const PASSWORD = 'ChangeMe123!';

let app: INestApplication;
let demoTenantId: string;
let ownerToken: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function tenantHeader(): { 'X-Tenant-Slug': string } {
  return { 'X-Tenant-Slug': SLUG };
}

function auth(token: string) {
  return { Authorization: `Bearer ${token}`, 'X-Tenant-Slug': SLUG };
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

/** ONLINE-интент mock-провайдера по заказу гостя → PENDING. */
async function createOnlinePayment(orderId: string, token: string): Promise<{ id: string; providerPaymentId: string }> {
  const res = await http()
    .post(`${API}/payments?token=${encodeURIComponent(token)}`)
    .set(tenantHeader())
    .send({ orderId, method: 'ONLINE', provider: 'mock' })
    .expect(201);
  const data = (res.body as { data: { id: string; providerPaymentId: string; status: string } }).data;
  expect(data.status).toBe('PENDING');
  return { id: data.id, providerPaymentId: data.providerPaymentId };
}

/** mock-webhook «succeeded» → платёж PAID. */
async function markPaid(providerPaymentId: string): Promise<void> {
  const { signWebhook } = await import('../../src/modules/payments/providers/payment-provider');
  const payload = JSON.stringify({ providerPaymentId, status: 'succeeded' });
  await http()
    .post(`${API}/payments/webhooks/mock`)
    .set('Content-Type', 'application/json')
    .set('x-mock-signature', signWebhook(Buffer.from(payload, 'utf8')))
    .send(payload)
    .expect(201);
}

async function refundEventsFor(paymentId: string): Promise<Array<{ orderId: string }>> {
  return db
    .select({ payload: outboxEvents.payload })
    .from(outboxEvents)
    .where(and(eq(outboxEvents.aggregateId, paymentId), eq(outboxEvents.eventType, 'refund.requested')))
    .then((rows) => rows.map((r) => r.payload as { orderId: string }));
}

describe('T04/T05: отмена заказа закрывает платёж и доставку (e2e)', () => {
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

  it('T1: PAID-заказ отменён стаффом → ровно один refund.requested; повторная отмена → 409 без дубля', async () => {
    const pid = await productId();
    const order = await createGuestOrder(pid);
    const payment = await createOnlinePayment(order.id, order.token);
    await markPaid(payment.providerPaymentId);

    // Стафф-отмена оплаченного заказа.
    await http()
      .post(`${API}/orders/${order.id}/cancel`)
      .set(auth(ownerToken))
      .send({ reason: 'Отмена менеджером' })
      .expect(201);

    // В outbox ровно ОДИН refund.requested по этому платежу.
    const events = await refundEventsFor(payment.id);
    expect(events).toHaveLength(1);
    expect(events[0]!.orderId).toBe(order.id);

    // Повторная отмена → 409 (status-guard), без второго refund-события.
    await http()
      .post(`${API}/orders/${order.id}/cancel`)
      .set(auth(ownerToken))
      .send({ reason: 'Ещё раз' })
      .expect(409);
    expect(await refundEventsFor(payment.id)).toHaveLength(1);
  });

  it('T2: PENDING-путь не регрессировал — платёж FAILED, refund.requested нет', async () => {
    const pid = await productId();
    const order = await createGuestOrder(pid);
    const payment = await createOnlinePayment(order.id, order.token);

    await http()
      .post(`${API}/orders/${order.id}/cancel`)
      .set(auth(ownerToken))
      .send({ reason: 'Отмена менеджера' })
      .expect(201);

    const rows = await withTenantTx(demoTenantId, async (tx) =>
      tx.select({ status: payments.status }).from(payments).where(eq(payments.id, payment.id)).limit(1),
    );
    expect(rows[0]!.status).toBe('FAILED');
    expect(await refundEventsFor(payment.id)).toHaveLength(0);
  });

  it('T3 (T05): WAITING-доставка и PENDING-платёж закрыты после отмены клиентом; доска чиста', async () => {
    const pid = await productId();

    // DELIVERY-заказ (lat/lon не заданы — зона/дистанция пропускаются, тариф базовый).
    const orderRes = await http()
      .post(`${API}/orders`)
      .set(tenantHeader())
      .set('Idempotency-Key', randomUUID())
      .send({
        orderType: 'DELIVERY',
        deliveryAddress: { text: 'ул. Теста, 1' },
        customerName: 'Гость',
        customerPhone: randomPhone(),
        items: [{ productId: pid, quantity: 3 }],
      })
      .expect(201);
    const order = (orderRes.body as { data: { id: string; customerAccessToken: string } }).data;
    const token = order.customerAccessToken;

    // До отмены: доставка WAITING на доске, платёж PENDING.
    const boardBefore = await http().get(`${API}/tenant/delivery`).set(auth(ownerToken)).expect(200);
    const before = (boardBefore.body as { data: Array<{ orderId: string; status: string }> }).data;
    expect(before.some((d) => d.orderId === order.id && d.status === 'WAITING')).toBe(true);

    const payment = await createOnlinePayment(order.id, token);

    // Клиент (гостевой токен) отменяет заказ.
    await http()
      .post(`${API}/orders/${order.id}/cancel-by-customer?token=${encodeURIComponent(token)}`)
      .set(tenantHeader())
      .send({ reason: 'Передумал' })
      .expect(201);

    // Доставка WAITING → CANCELLED, платёж PENDING → FAILED.
    const rows = await withTenantTx(demoTenantId, async (tx) => ({
      delivery: await tx
        .select({ status: deliveryOrders.status })
        .from(deliveryOrders)
        .where(eq(deliveryOrders.orderId, order.id))
        .limit(1),
      payment: await tx
        .select({ status: payments.status })
        .from(payments)
        .where(eq(payments.id, payment.id))
        .limit(1),
    }));
    expect(rows.delivery[0]!.status).toBe('CANCELLED');
    expect(rows.payment[0]!.status).toBe('FAILED');

    // Доска доставок не содержит отменённую доставку.
    const boardAfter = await http().get(`${API}/tenant/delivery`).set(auth(ownerToken)).expect(200);
    const after = (boardAfter.body as { data: Array<{ orderId: string }> }).data;
    expect(after.some((d) => d.orderId === order.id)).toBe(false);
  });
});
