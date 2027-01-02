/**
 * E2E: K2 «Ответственная доставка» — geo-presence, watchdog молчания, антифрод.
 * Требует инфраструктуры: docker compose up -d postgres redis. Данные: seed
 * (demo-shaurma, owner@demo.local TENANT_OWNER).
 *
 * JobsModule НЕ входит в AppModule — watchdog в e2e вызывается напрямую
 * (scanCourierGeoForTenant). Ассерты фильтруются по своего courierId
 * (demo-БД может быть загрязнена другими прогонами).
 *
 * T1 — ready с координатами → presence-ключ Redis + geoFresh=true в профиле;
 *      новый курьер (без geo-записей) → geoFresh=false.
 * T2 — координаты: невалидная пара → 422; lat без lon → 422; ready без
 *      координат разрешён (K1-контракт); ready=false разрешён всегда.
 * T3 — socket courier:presence → presence-ключ + geoFresh; при активной
 *      доставке — проекция delivery:location клиенту («одна точка входа»).
 * T4 — антифрод: старая точка (10 с назад, ~13 км) + новая → outbox
 *      courier.speed_anomaly (скорость > SPEED_ANOMALY_KMH).
 * T5 — watchdog: готовый курьер с молчанием > GEO_FRESHNESS → work_ready=false
 *      + outbox courier.geo_lost (source='shift'), атомарно в одной tx.
 * T6 — активная доставка: молчание > GEO_ALERT → outbox courier.geo_lost
 *      (source='active_order') с orderId; повторный скан → NX-дедупликация.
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
import { redis } from '../../src/database/redis';
import { tenants } from '../../src/database/schema/public/tenants';
import { outboxEvents } from '../../src/database/schema/public/outbox-events';
import { couriers } from '../../src/database/schema/tenant/couriers';
import { deliveryOrders } from '../../src/database/schema/tenant/delivery-orders';
import { withTenantTx } from '../../src/database/with-tenant-tx';
import { configuration } from '../../src/config/configuration';
import { courierPresenceKey } from '../../src/common/redis/courier-presence-cache';
import { scanCourierGeoForTenant } from '../../src/modules/delivery/courier-watchdog';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const PASSWORD = 'ChangeMe123!';

let app: INestApplication;
let port: number;
let tenantId: string;
let ownerToken: string;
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

/** Уникальный email для прогонов на одной БД. */
let emailSeq = 0;
function uniqueEmail(): string {
  emailSeq += 1;
  return `k2_${Date.now()}_${emailSeq}@demo.local`;
}

/** Замкнутый квадрат [lon0,lat0]→[lon0+d,lat0+d]. */
function square(lon0: number, lat0: number, d: number) {
  return {
    type: 'Polygon',
    coordinates: [[[lon0, lat0], [lon0 + d, lat0], [lon0 + d, lat0 + d], [lon0, lat0 + d], [lon0, lat0]]],
  };
}

/** Валидная зона внутри демо-зоны доставки (37.5–37.62 × 55.7–55.78). */
const VALID_ZONE = square(37.55, 55.72, 0.02);

interface CourierProfileBody {
  data: { id: string; approval: string; workReady: boolean; geoFresh: boolean };
}

interface RegisterBody {
  data: { accessToken: string; courier: { id: string; geoFresh: boolean } };
}

interface OutboxRow {
  id: number;
  eventType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
}

async function outboxRows(eventType: string, aggregateId: string): Promise<OutboxRow[]> {
  return db
    .select({
      id: outboxEvents.id,
      eventType: outboxEvents.eventType,
      aggregateId: outboxEvents.aggregateId,
      payload: outboxEvents.payload,
    })
    .from(outboxEvents)
    .where(
      and(
        eq(outboxEvents.tenantId, tenantId),
        eq(outboxEvents.eventType, eventType),
        eq(outboxEvents.aggregateId, aggregateId),
      ),
    );
}

async function waitForOutbox(eventType: string, aggregateId: string, timeoutMs = 5_000): Promise<OutboxRow[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await outboxRows(eventType, aggregateId);
    if (rows.length > 0) return rows;
    if (Date.now() >= deadline) throw new Error(`outbox ${eventType} для ${aggregateId} не появился за ${timeoutMs} мс`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function agoIso(seconds: number): string {
  return new Date(Date.now() - seconds * 1000).toISOString();
}

/** Сокет /staff (роль COURIER из JWT). */
function connectStaff(token: string): Socket {
  const socket = io(`http://127.0.0.1:${port}/staff`, {
    transports: ['websocket'],
    auth: { token },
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

/** Полный путь K1: register → approve (owner) → зона. Возвращает id+token курьера. */
async function createApprovedCourier(name: string): Promise<{ courierId: string; token: string; geoFresh: boolean }> {
  const res = await http()
    .post(`${API}/courier/register`)
    .set('X-Tenant-Slug', SLUG)
    .send({
      email: uniqueEmail(),
      password: PASSWORD,
      name,
      phone: randomPhone(),
      agreementVersion: 'v1',
    })
    .expect(201);
  const data = (res.body as RegisterBody).data;
  await http().post(`${API}/tenant/couriers/${data.courier.id}/approve`).set(auth(ownerToken)).send({}).expect(201);
  await http()
    .put(`${API}/courier/zone`)
    .set(auth(data.accessToken))
    .send({ zone: VALID_ZONE })
    .expect(200);
  return { courierId: data.courier.id, token: data.accessToken, geoFresh: data.courier.geoFresh };
}

async function profileOf(token: string): Promise<CourierProfileBody['data']> {
  const res = await http().get(`${API}/courier/profile`).set(auth(token)).expect(200);
  return (res.body as CourierProfileBody).data;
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
      deliveryAddress: { lat: 55.75, lon: 37.6, text: 'ул. Presence, 1' },
      items: [{ productId: await productId(), quantity: 2 }],
    });
  if (res.status !== 201) {
    throw new Error(`POST /orders → ${res.status}: ${JSON.stringify(res.body)}`);
  }
  const data = (res.body as { data: { id: string; customerAccessToken: string } }).data;
  return { id: data.id, token: data.customerAccessToken };
}

describe('K2: geo-presence, watchdog, антифрод (e2e)', () => {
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
  });

  afterAll(async () => {
    for (const socket of sockets) socket.close();
    await app?.close();
  });

  it('T1: ready с координатами → presence-ключ + geoFresh=true; новый курьер → false', async () => {
    const courier = await createApprovedCourier('Курьер K2 T1');
    // Новый курьер geo не публиковал — freshness=false (register-профиль и GET).
    expect(courier.geoFresh).toBe(false);
    expect((await profileOf(courier.token)).geoFresh).toBe(false);

    await http()
      .post(`${API}/courier/ready`)
      .set(auth(courier.token))
      .send({ ready: true, lat: 55.73, lon: 37.56 })
      .expect(201);

    // Presence-ключ и маркер «последняя известная точка» в Redis.
    const raw = await redis.get(courierPresenceKey(tenantId, courier.courierId));
    expect(raw).not.toBeNull();
    const point = JSON.parse(raw!) as { lat: number; lon: number; recordedAt: string };
    expect(point).toMatchObject({ lat: 55.73, lon: 37.56 });
    expect(await redis.get(`courier:geo_last:${tenantId}:${courier.courierId}`)).not.toBeNull();

    expect((await profileOf(courier.token)).geoFresh).toBe(true);
  });

  it('T2: координаты ready — невалидная пара 422; lat без lon 422; без координат и ready=false разрешены', async () => {
    const courier = await createApprovedCourier('Курьер K2 T2');

    // zod-границы: lat вне диапазона → 422.
    const badLat = await http().post(`${API}/courier/ready`).set(auth(courier.token)).send({ ready: true, lat: 95, lon: 37.6 }).expect(422);
    expect((badLat.body as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');

    // Сервисная проверка полноты пары: lat без lon → 422.
    const halfPair = await http().post(`${API}/courier/ready`).set(auth(courier.token)).send({ ready: true, lat: 55.73 }).expect(422);
    expect((halfPair.body as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');

    // K1-контракт: готовность БЕЗ координат разрешена (presence не создаётся).
    const noCoords = await http().post(`${API}/courier/ready`).set(auth(courier.token)).send({ ready: true }).expect(201);
    expect((noCoords.body as { data: { workReady: boolean } }).data.workReady).toBe(true);
    expect(await redis.get(courierPresenceKey(tenantId, courier.courierId))).toBeNull();

    // Выключение всегда разрешено.
    const off = await http().post(`${API}/courier/ready`).set(auth(courier.token)).send({ ready: false }).expect(201);
    expect((off.body as { data: { workReady: boolean } }).data.workReady).toBe(false);
  });

  it('T3: socket courier:presence → presence-ключ + geoFresh; активная доставка → delivery:location клиенту', async () => {
    const courier = await createApprovedCourier('Курьер K2 T3');
    const order = await createDeliveryOrder();
    const [delivery] = await withTenantTx(tenantId, async (tx) =>
      tx.select({ id: deliveryOrders.id }).from(deliveryOrders).where(eq(deliveryOrders.orderId, order.id)).limit(1),
    );
    await http().post(`${API}/tenant/delivery/${delivery!.id}/assign`).set(auth(ownerToken)).send({ courierId: courier.courierId }).expect(201);

    const client = io(`http://127.0.0.1:${port}/client`, {
      transports: ['websocket'],
      auth: { tenantSlug: SLUG, orderId: order.id, orderToken: order.token },
      reconnection: false,
    });
    sockets.push(client);
    await once(client, 'connect');
    const subscribed = new Promise<{ ok: boolean }>((resolve) => {
      client.emit('order:subscribe', { orderId: order.id, token: order.token }, resolve);
    });
    expect((await subscribed).ok).toBe(true);

    const projected = once<{ orderId: string; lat: number }>(client, 'delivery:location');
    const staff = connectStaff(courier.token);
    await once(staff, 'connect');
    staff.emit('courier:presence', { lat: 55.731, lon: 37.561 });

    // Клиентская проекция — «одна точка входа» (без deliveryId в emit курьера).
    expect(await projected).toMatchObject({ orderId: order.id, lat: 55.731 });

    // Presence-ключ per-courier + geoFresh в профиле.
    const deadline = Date.now() + 5_000;
    let raw: string | null = null;
    while (Date.now() < deadline) {
      raw = await redis.get(courierPresenceKey(tenantId, courier.courierId));
      if (raw) break;
      await sleep(150);
    }
    expect(raw).not.toBeNull();
    expect((await profileOf(courier.token)).geoFresh).toBe(true);
  });

  it('T4: антифрод — точка через ~13 км за 10 с → outbox courier.speed_anomaly', async () => {
    const courier = await createApprovedCourier('Курьер K2 T4');

    // Подделываем ПРЕДЫДУЩУЮ точку: ~13 км (0.1° lat + 0.1° lon), 10 с назад.
    await redis.set(
      courierPresenceKey(tenantId, courier.courierId),
      JSON.stringify({ lat: 55.85, lon: 37.7, recordedAt: agoIso(10) }),
      'EX',
      120,
    );

    const staff = connectStaff(courier.token);
    await once(staff, 'connect');
    staff.emit('courier:presence', { lat: 55.75, lon: 37.6 });

    const rows = await waitForOutbox('courier.speed_anomaly', courier.courierId);
    const payload = rows[0]!.payload as Record<string, unknown>;
    expect(payload).toMatchObject({
      courierId: courier.courierId,
      thresholdKmh: configuration().SPEED_ANOMALY_KMH,
    });
    expect(Number(payload.speedKmh)).toBeGreaterThan(configuration().SPEED_ANOMALY_KMH);
    // Коды/токены в payload не leaking.
    expect(JSON.stringify(payload)).not.toMatch(/token|password/i);
  });

  it('T5: watchdog — молчание готового курьера > GEO_FRESHNESS → work_ready=false + outbox geo_lost (shift)', async () => {
    const courier = await createApprovedCourier('Курьер K2 T5');
    // Готовность без координат (K1), затем «молчание»: geo_last возрастом
    // больше порога freshness (динамически — env может переопределять).
    await http().post(`${API}/courier/ready`).set(auth(courier.token)).send({ ready: true }).expect(201);
    const silence = configuration().GEO_FRESHNESS_SECONDS + 40;
    await redis.set(`courier:geo_last:${tenantId}:${courier.courierId}`, agoIso(silence), 'EX', 86_400);

    const result = await scanCourierGeoForTenant(tenantId);
    expect(result.checked).toBeGreaterThanOrEqual(1);

    // work_ready выключен авто.
    const [row] = await withTenantTx(tenantId, async (tx) =>
      tx.select({ workReady: couriers.workReady }).from(couriers).where(eq(couriers.id, courier.courierId)).limit(1),
    );
    expect(row!.workReady).toBe(false);

    // Outbox courier.geo_lost source='shift' — в той же tx, что и UPDATE.
    const events = await outboxRows('courier.geo_lost', courier.courierId);
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0]!.payload).toMatchObject({ courierId: courier.courierId, source: 'shift' });
  });

  it('T6: активная доставка — молчание > GEO_ALERT → алерт active_order; повторный скан дедуплицирован', async () => {
    const courier = await createApprovedCourier('Курьер K2 T6');
    // workReady=false (не включали) — изолируем алерт от авто-выключения.
    const order = await createDeliveryOrder();
    const [delivery] = await withTenantTx(tenantId, async (tx) =>
      tx.select({ id: deliveryOrders.id }).from(deliveryOrders).where(eq(deliveryOrders.orderId, order.id)).limit(1),
    );
    await http().post(`${API}/tenant/delivery/${delivery!.id}/assign`).set(auth(ownerToken)).send({ courierId: courier.courierId }).expect(201);

    const silence = configuration().GEO_ALERT_SECONDS + 20;
    await redis.set(`courier:geo_last:${tenantId}:${courier.courierId}`, agoIso(silence), 'EX', 86_400);

    // Скан 1: алерт fired (NX-маркер новый).
    await scanCourierGeoForTenant(tenantId);
    const events1 = await outboxRows('courier.geo_lost', courier.courierId);
    expect(events1.length).toBeGreaterThanOrEqual(1);
    expect(events1[0]!.payload).toMatchObject({ courierId: courier.courierId, source: 'active_order', orderId: order.id });

    // Скан 2: NX-маркер ещё жив (эпизод молчания не прерывался) → без нового события.
    await scanCourierGeoForTenant(tenantId);
    const events2 = await outboxRows('courier.geo_lost', courier.courierId);
    expect(events2.length).toBe(events1.length);
  });
});