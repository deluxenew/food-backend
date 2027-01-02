/**
 * E2E: очередь → READY после кухни (P1).
 * Требует инфраструктуры: docker compose up -d postgres redis.
 * Данные: seed (demo-shaurma, owner@demo.local, пароль ChangeMe123!).
 *
 * Проверяем:
 *  T1 — advance через все станции переводит заказ COOKING → READY (version+1);
 *       гость /client получает проекцию order:ready И order:status_changed{to:READY},
 *       outbox содержит ровно одно queue.order_ready по заказу;
 *  T2 — каждый advance пишет queue.updated (в той же транзакции), а последний
 *       (закрывающий позицию) — ещё и order.status_changed (to READY) +
 *       queue.order_ready;
 *  T3 — advance не-COOKING заказа (CONFIRMED) → 409 ORDER_INVALID_TRANSITION,
 *       мутаций нет (позиция и статус не меняются); после COOKING advance работает;
 *  T4 — L3: getOrder отдаёт queuePosition/estimatedMinutes заказа в активной
 *       очереди (позиция > 0, ETA — число; совпадает с /tenant/queue); после
 *       закрытия позиции (READY) оба поля null.
 *  T5 — B: РУЧНОЙ PATCH COOKING→READY закрывает активную позицию (борд не
 *       содержит заказ, getOrder → null/null; queue.updated в outbox).
 *  T6 — T11: после закрытия позиции оставшиеся позиции ПЛОТНО перенумерованы
 *       (вторая становится «позиция 1», без дыр от закрытых); последний
 *       queue.updated несёт свежий плотный снапшот.
 */
import { randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { io, type Socket } from 'socket.io-client';
import { eq } from 'drizzle-orm';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';
import { outboxEvents } from '../../src/database/schema/public/outbox-events';

const API = '/api/v1';
const PASSWORD = 'ChangeMe123!';
const SLUG = 'demo-shaurma';

interface MenuResponse {
  data: Array<{ products: Array<{ id: string }> }>;
}

interface OrderResponse {
  data: {
    id: string;
    orderNumber: number;
    version: number;
    status: string;
    /** Гостевой токен витрины (из ответа создания заказа). */
    customerAccessToken?: string;
    /** Позиция в активной очереди (L3, getOrder); null — заказа нет в очереди. */
    queuePosition: number | null;
    /** Оценка минут очереди (L3, getOrder); null — заказа нет в очереди. */
    estimatedMinutes: number | null;
  };
}

interface OrderReadyPayload {
  orderId: string;
  orderNumber: number;
  /** Курсор resync (sequence строки outbox). */
  sequence: number;
}

interface StatusChangedPayload {
  orderId: string;
  orderNumber: number;
  from: string;
  to: string;
  sequence: number;
}

interface LoginResponse {
  data: { accessToken: string };
}

interface QueueResponse {
  data: Array<{ orderId: string; position: number; orderStatus: string; stationId: string | null }>;
}

interface ErrorBody {
  error: { code: string };
}

let app: INestApplication;
let ownerToken: string;
let port = 0;
const sockets: Socket[] = [];

function http(): request.Agent {
  return request(app.getHttpServer());
}

/** Подключение гостя к /client; резолв на 'connect' (auth проверяется приложением). */
function connectGuest(auth: Record<string, string>): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(`http://127.0.0.1:${port}/client`, {
      auth,
      transports: ['websocket'],
      reconnection: false,
      timeout: 5000,
    });
    sockets.push(socket);
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', (err) => reject(err));
  });
}

/** Ожидание одного события (таймаут — дренаж outbox может идти с задержкой). */
function once<T>(socket: Socket, event: string, timeoutMs = 10_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Таймаут ожидания события ${event}`)), timeoutMs);
    socket.once(event, (data: T) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

/**
 * Ожидание события с predicate: дренаж outbox может доставить клиенту СТАРЫЕ
 * события заказа (backlog drained после входа в комнату) — ждём нужное,
 * пропуская неподходящие.
 */
function onceMatching<T>(socket: Socket, event: string, predicate: (payload: T) => boolean, timeoutMs = 10_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const handler = (data: T) => {
      if (!predicate(data)) return;
      clearTimeout(timer);
      resolve(data);
    };
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Таймаут ожидания события ${event}`));
    }, timeoutMs);
    socket.on(event, handler);
  });
}

async function createOrder(): Promise<OrderResponse['data']> {
  const menuRes = await http().get(`${API}/menu`).set('X-Tenant-Slug', SLUG).expect(200);
  const productId = (menuRes.body as MenuResponse).data[0]!.products[0]!.id;
  const res = await http()
    .post(`${API}/orders`)
    .set('X-Tenant-Slug', SLUG)
    .set('Idempotency-Key', randomUUID())
    // quantity=2: сумма ≥ minOrder точки (300.00 в сее).
    .send({ orderType: 'TAKEAWAY', items: [{ productId, quantity: 2 }] })
    .expect(201);
  return (res.body as OrderResponse).data;
}

async function patchStatus(orderId: string, status: string, version: number): Promise<number> {
  const res = await http()
    .patch(`${API}/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .set('X-Tenant-Slug', SLUG)
    .send({ status, version })
    .expect(200);
  return (res.body as OrderResponse).data.version;
}

async function getOrder(orderId: string): Promise<OrderResponse['data']> {
  const res = await http()
    .get(`${API}/orders/${orderId}`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .set('X-Tenant-Slug', SLUG)
    .expect(200);
  return (res.body as OrderResponse).data;
}

/** Позиция заказа в активной очереди (undefined — заказа нет в очереди). */
async function getQueueEntry(orderId: string): Promise<QueueResponse['data'][number] | undefined> {
  const res = await http()
    .get(`${API}/tenant/queue`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .set('X-Tenant-Slug', SLUG)
    .expect(200);
  return (res.body as QueueResponse).data.find((q) => q.orderId === orderId);
}

/** Весь активный список очереди (сортировка по позиции). */
async function getQueueList(): Promise<QueueResponse['data']> {
  const res = await http()
    .get(`${API}/tenant/queue`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .set('X-Tenant-Slug', SLUG)
    .expect(200);
  return (res.body as QueueResponse).data;
}

/** Счётчики outbox по заказу: status_changed(to READY), queue.order_ready и queue.updated с его позицией. */
async function outboxCounts(orderId: string): Promise<{ statusToReady: number; orderReady: number; queueUpdated: number }> {
  const rows = await db.select().from(outboxEvents);
  let statusToReady = 0;
  let orderReady = 0;
  let queueUpdated = 0;
  for (const row of rows) {
    const payload = (row.payload ?? {}) as { to?: string; orderId?: string; positions?: Array<{ orderId?: string }> };
    if (row.eventType === 'order.status_changed' && row.aggregateId === orderId && payload.to === 'READY') {
      statusToReady += 1;
    }
    if (row.eventType === 'queue.order_ready' && row.aggregateId === orderId && payload.orderId === orderId) {
      orderReady += 1;
    }
    if (row.eventType === 'queue.updated' && Array.isArray(payload.positions) && payload.positions.some((p) => p?.orderId === orderId)) {
      queueUpdated += 1;
    }
  }
  return { statusToReady, orderReady, queueUpdated };
}

/** Счётчик ВСЕХ queue.updated (после закрытия позиции снапшот уже без заказа). */
async function countQueueUpdated(): Promise<number> {
  const rows = await db.select({ id: outboxEvents.id }).from(outboxEvents).where(eq(outboxEvents.eventType, 'queue.updated'));
  return rows.length;
}

describe('очередь → READY после кухни (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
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
    const address = app.getHttpServer().address();
    port = typeof address === 'object' && address ? address.port : 0;

    const loginRes = await http().post(`${API}/auth/login`).send({ email: 'owner@demo.local', password: PASSWORD }).expect(201);
    ownerToken = (loginRes.body as LoginResponse).data.accessToken;
  });

  afterAll(async () => {
    for (const socket of sockets) socket.disconnect();
    await app?.close();
  });

  it('T1: advance через все станции — заказ COOKING становится READY; гость получает order:ready', async () => {
    const order = await createOrder();
    await patchStatus(order.id, 'CONFIRMED', order.version);
    await patchStatus(order.id, 'COOKING', order.version + 1);

    // Гость /client: handshake orderId+orderToken → комната order:{orderId}
    // при подключении (владение проверено). Подписка до финального advance.
    const guest = await connectGuest({
      tenantSlug: SLUG,
      orderId: order.id,
      orderToken: order.customerAccessToken ?? '',
    });

    // Слушатели регистрируются ДО advance: дренаж outbox может доставить READY
    // раньше HTTP-ответа последнего advance. Дренаж же может принести и СТАРЫЕ
    // status_changed (CONFIRMED/COOKING) — ждём именно то:READY через predicate.
    const readyPromise = once<OrderReadyPayload>(guest, 'order:ready');
    const statusPromise = onceMatching<StatusChangedPayload>(guest, 'order:status_changed', (p) => p.to === 'READY');

    // Станции демо-тенанта: Гриль → Сборка → Упаковка. Первый advance назначает
    // первую станцию, последний закрывает позицию → READY. Ограничитель 10.
    let current = await getOrder(order.id);
    for (let i = 0; i < 10 && current.status !== 'READY'; i++) {
      await http()
        .post(`${API}/tenant/queue/${order.id}/advance`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .set('X-Tenant-Slug', SLUG)
        .expect(201);
      current = await getOrder(order.id);
    }

    expect(current.status).toBe('READY');
    // CONFIRMED(+1) + COOKING(+1) + READY(+1) = version + 3 от создания.
    expect(current.version).toBe(order.version + 3);

    // Клиентский сокет получил ОБА события финального advance: проекцию
    // queue.order_ready (order:ready) и смену статуса (order:status_changed{to:READY}).
    const [ready, statusChanged] = await Promise.all([readyPromise, statusPromise]);
    expect(ready).toEqual(
      expect.objectContaining({ orderId: order.id, orderNumber: order.orderNumber }),
    );
    expect(typeof ready.sequence).toBe('number');
    expect(statusChanged).toEqual(
      expect.objectContaining({ orderId: order.id, from: 'COOKING', to: 'READY' }),
    );

    // Outbox: ровно одно queue.order_ready по заказу (пишет только финальный
    // advance, в той же транзакции, что и статус READY).
    const counts = await outboxCounts(order.id);
    expect(counts.orderReady).toBe(1);
    expect(counts.statusToReady).toBe(1);
  });

  it('T2: advance пишет queue.updated в той же транзакции; финальный — ещё status_changed(to READY) и queue.order_ready', async () => {
    const order = await createOrder();
    await patchStatus(order.id, 'CONFIRMED', order.version);
    await patchStatus(order.id, 'COOKING', order.version + 1);

    let prev = await outboxCounts(order.id);
    // CONFIRMED создаёт позицию и пишет queue.updated с ней же (база замера —
    // уже после CONFIRMED/COOKING): счётчик по позиции заказа ≥ 1.
    expect(prev.queueUpdated).toBeGreaterThanOrEqual(1);
    expect(prev.orderReady).toBe(0);
    let current = await getOrder(order.id);
    const diffs: Array<{ statusToReady: number; orderReady: number; queueUpdated: number }> = [];

    for (let i = 0; i < 10 && current.status !== 'READY'; i++) {
      await http()
        .post(`${API}/tenant/queue/${order.id}/advance`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .set('X-Tenant-Slug', SLUG)
        .expect(201);
      const next = await outboxCounts(order.id);
      diffs.push({
        statusToReady: next.statusToReady - prev.statusToReady,
        orderReady: next.orderReady - prev.orderReady,
        queueUpdated: next.queueUpdated - prev.queueUpdated,
      });
      prev = next;
      current = await getOrder(order.id);
    }

    expect(current.status).toBe('READY');
    // Финальный advance закрывает позицию: queue.updated уже БЕЗ позиции заказа,
    // плюс order.status_changed(to READY) и queue.order_ready — оба в той же транзакции.
    expect(diffs[diffs.length - 1]).toEqual({ statusToReady: 1, orderReady: 1, queueUpdated: 0 });
    // Промежуточные advance'ы: queue.updated с позицией заказа, без status_changed/order_ready.
    for (const diff of diffs.slice(0, -1)) {
      expect(diff).toEqual({ statusToReady: 0, orderReady: 0, queueUpdated: 1 });
    }
    // Всего advance'ов ≥ 1; позиции заказа мелькали в очереди на всех, кроме финального.
    expect(diffs.length).toBeGreaterThanOrEqual(1);
  });

  it('T3: advance не-COOKING заказа → 409 ORDER_INVALID_TRANSITION, мутаций нет', async () => {
    const order = await createOrder();
    await patchStatus(order.id, 'CONFIRMED', order.version);

    // Заказ в очереди на CONFIRMED; фиксируем позицию до попытки advance.
    const before = await getQueueEntry(order.id);
    expect(before).toBeDefined();

    const res = await http()
      .post(`${API}/tenant/queue/${order.id}/advance`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(409);
    expect((res.body as ErrorBody).error.code).toBe('ORDER_INVALID_TRANSITION');

    // Мутаций нет: статус остался CONFIRMED, позиция не сдвинулась, заказ в очереди.
    const current = await getOrder(order.id);
    expect(current.status).toBe('CONFIRMED');
    const after = await getQueueEntry(order.id);
    expect(after).toBeDefined();
    expect(after!.position).toBe(before!.position);
    expect(after!.stationId).toBe(before!.stationId);

    // После перевода в COOKING advance работает: заказ доходит до READY.
    await patchStatus(order.id, 'COOKING', current.version);
    let cooking = await getOrder(order.id);
    for (let i = 0; i < 10 && cooking.status !== 'READY'; i++) {
      await http()
        .post(`${API}/tenant/queue/${order.id}/advance`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .set('X-Tenant-Slug', SLUG)
        .expect(201);
      cooking = await getOrder(order.id);
    }
    expect(cooking.status).toBe('READY');
  });

  it('T4: getOrder отдаёт queuePosition/estimatedMinutes очереди; после READY — null (L3)', async () => {
    const order = await createOrder();

    // До CONFIRMED заказа нет в активной очереди — оба поля null.
    const created = await getOrder(order.id);
    expect(created.queuePosition).toBeNull();
    expect(created.estimatedMinutes).toBeNull();

    // CONFIRMED — заказ входит в очередь: позиция > 0, ETA — число.
    await patchStatus(order.id, 'CONFIRMED', created.version);
    const inQueue = await getOrder(order.id);
    expect(inQueue.queuePosition).toBeGreaterThan(0);
    expect(typeof inQueue.estimatedMinutes).toBe('number');
    // Позиция из getOrder совпадает с позицией из списка очереди.
    const entry = await getQueueEntry(order.id);
    expect(entry).toBeDefined();
    expect(inQueue.queuePosition).toBe(entry!.position);

    // Финальный advance закрывает позицию → READY: оба поля снова null.
    await patchStatus(order.id, 'COOKING', inQueue.version);
    let current = await getOrder(order.id);
    for (let i = 0; i < 10 && current.status !== 'READY'; i++) {
      await http()
        .post(`${API}/tenant/queue/${order.id}/advance`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .set('X-Tenant-Slug', SLUG)
        .expect(201);
      current = await getOrder(order.id);
    }
    expect(current.status).toBe('READY');
    expect(current.queuePosition).toBeNull();
    expect(current.estimatedMinutes).toBeNull();
  });

  it('T5: ручной PATCH READY закрывает позицию очереди (B)', async () => {
    const order = await createOrder();
    await patchStatus(order.id, 'CONFIRMED', order.version);
    await patchStatus(order.id, 'COOKING', order.version + 1);

    // До ручного READY заказ в активной очереди.
    const inQueue = await getQueueEntry(order.id);
    expect(inQueue).toBeDefined();
    expect(inQueue!.position).toBeGreaterThan(0);

    // Базовый счётчик queue.updated: после READY снапшот позиции уже БЕЗ заказа,
    // поэтому считаем все события этого типа (не по позиции заказа).
    const before = await countQueueUpdated();

    // Ручной PATCH COOKING→READY (без advance).
    await patchStatus(order.id, 'READY', order.version + 2);

    // Борд очереди заказ НЕ содержит; getOrder — null/null (позиция закрыта).
    expect(await getQueueEntry(order.id)).toBeUndefined();
    const current = await getOrder(order.id);
    expect(current.status).toBe('READY');
    expect(current.queuePosition).toBeNull();
    expect(current.estimatedMinutes).toBeNull();

    // queue.updated написано в той же транзакции, что и статус READY.
    expect(await countQueueUpdated()).toBe(before + 1);
  });

  it('T6: после закрытия позиции оставшиеся позиции плотно перенумерованы (T11)', async () => {
    const first = await createOrder();
    const second = await createOrder();
    await patchStatus(first.id, 'CONFIRMED', first.version);
    await patchStatus(second.id, 'CONFIRMED', second.version);

    // Оба в очереди; второй подтверждён после первого — позиция следующая.
    const q1 = await getQueueEntry(first.id);
    const q2 = await getQueueEntry(second.id);
    expect(q1).toBeDefined();
    expect(q2).toBeDefined();
    expect(q2!.position).toBe(q1!.position + 1);

    // Закрываем первую позицию: COOKING → РУЧНОЙ READY (путь orders.updateStatus —
    // до T11 оставшиеся позиции сохраняли старые номера с «дырами»).
    await patchStatus(first.id, 'COOKING', first.version + 1);
    await patchStatus(first.id, 'READY', first.version + 2);

    // Список плотный (1..N): перенумерация покрывает все активные позиции тенанта;
    // второй был последним в очереди → получает позицию N.
    const list = await getQueueList();
    expect(list.map((q) => q.position)).toEqual(list.map((_, i) => i + 1));
    const after = list.find((q) => q.orderId === second.id);
    expect(after).toBeDefined();
    expect(after!.position).toBe(list.length);

    // getOrder (L3) — тот же плотный ранг, а не «дыра» закрытой позиции.
    const guestView = await getOrder(second.id);
    expect(guestView.queuePosition).toBe(after!.position);

    // Последний queue.updated несёт СВЕЖИЙ плотный снапшот (fan-out не устаревшие номера).
    const rows = await db
      .select({ id: outboxEvents.id, payload: outboxEvents.payload })
      .from(outboxEvents)
      .where(eq(outboxEvents.eventType, 'queue.updated'));
    let last: { id: number; payload: unknown } | null = null;
    for (const row of rows) {
      if (last === null || row.id > last.id) last = row;
    }
    expect(last).not.toBeNull();
    const payload = last!.payload as { positions?: Array<{ orderId: string; position: number }> };
    const positions = payload.positions ?? [];
    expect(positions.map((p) => p.position)).toEqual(positions.map((_, i) => i + 1));
    expect(positions.find((p) => p.orderId === second.id)?.position).toBe(after!.position);

    // Гигиена: закрываем вторую позицию (тест не оставляет активную очередь).
    await patchStatus(second.id, 'COOKING', second.version + 1);
    await patchStatus(second.id, 'READY', second.version + 2);
    expect(await getQueueEntry(second.id)).toBeUndefined();
  });
});
