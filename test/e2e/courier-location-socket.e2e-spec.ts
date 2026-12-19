/**
 * E2E: R1.1c (Prompts 18) — socket courier:location → Redis last-point →
 * проекция delivery:location в комнату заказа и lastCourierLocation в GET /orders/:id.
 * Требует инфраструктуры: docker compose up -d postgres redis.
 */
import { randomInt, randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { io, type Socket } from 'socket.io-client';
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
let port: number;
let tenantId: string;
let ownerToken: string;
let courierToken: string;
let courierId: string;
const sockets: Socket[] = [];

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
async function productId(): Promise<string> {
  const menu = await http().get(`${API}/menu`).set('X-Tenant-Slug', SLUG).expect(200);
  return (menu.body as { data: Array<{ products: Array<{ id: string }> }> }).data[0]!.products[0]!.id;
}
async function createDeliveryOrder(): Promise<{ id: string; token: string }> {
  const res = await http()
    .post(`${API}/orders`)
    .set('X-Tenant-Slug', SLUG)
    .set('Idempotency-Key', randomUUID())
    .send({
      orderType: 'DELIVERY',
      customerPhone: randomPhone(),
      deliveryAddress: { lat: 55.75, lon: 37.6, text: 'ул. Socket, 1' },
      items: [{ productId: await productId(), quantity: 2 }],
    })
    .expect(201);
  const data = (res.body as { data: { id: string; customerAccessToken: string } }).data;
  return { id: data.id, token: data.customerAccessToken };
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
function connect(path: string, authData: Record<string, unknown>): Socket {
  const socket = io(`http://127.0.0.1:${port}${path}`, {
    transports: ['websocket'],
    auth: authData,
    reconnection: false,
  });
  sockets.push(socket);
  return socket;
}
function once<T>(socket: Socket, event: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`нет события ${event}`)), 5_000);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

describe('R1.1c: socket-трекинг (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
    await app.listen(0);
    const address = app.getHttpServer().address();
    port = typeof address === 'object' && address ? address.port : 0;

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
    for (const socket of sockets) socket.close();
    await app?.close();
  });

  it('courier:location → delivery:location подписчику + lastCourierLocation в GET /orders/:id', async () => {
    const order = await createDeliveryOrder();
    const deliveryId = await deliveryIdFor(order.id);
    await assign(deliveryId);

    const client = connect('/client', { tenantSlug: SLUG, orderId: order.id, orderToken: order.token });
    await once(client, 'connect');
    const subscribed = new Promise<{ ok: boolean }>((resolve) => {
      client.emit('order:subscribe', { orderId: order.id, token: order.token }, resolve);
    });
    expect((await subscribed).ok).toBe(true);

    const projected = once<{ orderId: string; deliveryId: string; lat: number }>(client, 'delivery:location');
    const courier = connect('/staff', { token: courierToken });
    await once(courier, 'connect');
    courier.emit('courier:location', { deliveryId, lat: 55.752, lon: 37.602 });

    const payload = await projected;
    expect(payload).toMatchObject({ orderId: order.id, deliveryId, lat: 55.752 });

    const detail = await http().get(`${API}/orders/${order.id}?token=${encodeURIComponent(order.token)}`).set('X-Tenant-Slug', SLUG).expect(200);
    expect((detail.body as { data: { lastCourierLocation: { lat: number; lon: number } } }).data.lastCourierLocation)
      .toMatchObject({ lat: 55.752, lon: 37.602 });
  });

  it('троттл 5 с: вторая публикация сразу не рассылается; не-COURIER не публикует', async () => {
    const order = await createDeliveryOrder();
    const deliveryId = await deliveryIdFor(order.id);
    await assign(deliveryId);

    const client = connect('/client', { tenantSlug: SLUG, orderId: order.id, orderToken: order.token });
    await once(client, 'connect');
    const subscribed = new Promise<{ ok: boolean }>((resolve) => {
      client.emit('order:subscribe', { orderId: order.id, token: order.token }, resolve);
    });
    expect((await subscribed).ok).toBe(true);

    const courier = connect('/staff', { token: courierToken });
    await once(courier, 'connect');
    const first = once<{ orderId: string }>(client, 'delivery:location');
    courier.emit('courier:location', { deliveryId, lat: 55.753, lon: 37.603 });
    await first;
    courier.emit('courier:location', { deliveryId, lat: 55.754, lon: 37.604 });

    const owner = connect('/staff', { token: ownerToken });
    await once(owner, 'connect');
    owner.emit('courier:location', { deliveryId, lat: 55.755, lon: 37.605 });

    let extra = 0;
    client.on('delivery:location', () => {
      extra += 1;
    });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(extra).toBe(0);
  });
});
