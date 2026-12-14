/**
 * E2E: очередь → READY после кухни (P1).
 * Требует инфраструктуры: docker compose up -d postgres redis.
 * Данные: seed (demo-shaurma, owner@demo.local, пароль ChangeMe123!).
 *
 * Проверяем:
 *  T1 — advance через все станции переводит заказ COOKING → READY (version+1);
 *  T2 — каждый advance пишет queue.updated (в той же транзакции), а последний
 *       (закрывающий позицию) — ещё и order.status_changed (to READY);
 *  T3 — advance не-COOKING заказа (CONFIRMED) → 409 ORDER_INVALID_TRANSITION,
 *       мутаций нет (позиция и статус не меняются); после COOKING advance работает.
 */
import { randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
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
  };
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

function http(): request.Agent {
  return request(app.getHttpServer());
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

/** Счётчики outbox по заказу: status_changed(to READY) и queue.updated с его позицией. */
async function outboxCounts(orderId: string): Promise<{ statusToReady: number; queueUpdated: number }> {
  const rows = await db.select().from(outboxEvents);
  let statusToReady = 0;
  let queueUpdated = 0;
  for (const row of rows) {
    const payload = (row.payload ?? {}) as { to?: string; positions?: Array<{ orderId?: string }> };
    if (row.eventType === 'order.status_changed' && row.aggregateId === orderId && payload.to === 'READY') {
      statusToReady += 1;
    }
    if (row.eventType === 'queue.updated' && Array.isArray(payload.positions) && payload.positions.some((p) => p?.orderId === orderId)) {
      queueUpdated += 1;
    }
  }
  return { statusToReady, queueUpdated };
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

    const loginRes = await http().post(`${API}/auth/login`).send({ email: 'owner@demo.local', password: PASSWORD }).expect(201);
    ownerToken = (loginRes.body as LoginResponse).data.accessToken;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('T1: advance через все станции — заказ COOKING становится READY', async () => {
    const order = await createOrder();
    await patchStatus(order.id, 'CONFIRMED', order.version);
    await patchStatus(order.id, 'COOKING', order.version + 1);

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
  });

  it('T2: advance пишет queue.updated в той же транзакции; финальный — ещё status_changed(to READY)', async () => {
    const order = await createOrder();
    await patchStatus(order.id, 'CONFIRMED', order.version);
    await patchStatus(order.id, 'COOKING', order.version + 1);

    let prev = await outboxCounts(order.id);
    // CONFIRMED создаёт позицию и пишет queue.updated с ней же (база замера —
    // уже после CONFIRMED/COOKING): счётчик по позиции заказа ≥ 1.
    expect(prev.queueUpdated).toBeGreaterThanOrEqual(1);
    let current = await getOrder(order.id);
    const diffs: Array<{ statusToReady: number; queueUpdated: number }> = [];

    for (let i = 0; i < 10 && current.status !== 'READY'; i++) {
      await http()
        .post(`${API}/tenant/queue/${order.id}/advance`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .set('X-Tenant-Slug', SLUG)
        .expect(201);
      const next = await outboxCounts(order.id);
      diffs.push({ statusToReady: next.statusToReady - prev.statusToReady, queueUpdated: next.queueUpdated - prev.queueUpdated });
      prev = next;
      current = await getOrder(order.id);
    }

    expect(current.status).toBe('READY');
    // Финальный advance закрывает позицию: queue.updated уже БЕЗ позиции заказа,
    // плюс order.status_changed(to READY) — оба в той же транзакции.
    expect(diffs[diffs.length - 1]).toEqual({ statusToReady: 1, queueUpdated: 0 });
    // Промежуточные advance'ы: queue.updated с позицией заказа, без status_changed.
    for (const diff of diffs.slice(0, -1)) {
      expect(diff).toEqual({ statusToReady: 0, queueUpdated: 1 });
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
});
