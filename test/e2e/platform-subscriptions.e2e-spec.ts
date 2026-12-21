/**
 * E2E: платформенный жизненный цикл подписок и инвойсов (B-SA2).
 * Инфра: docker compose up -d postgres redis. Данные: seed (демо-подписки + демо-инвойсы).
 *
 * T1 — GET /platform/subscriptions: строки содержат аддитивный `id` (для :id-операций),
 *      tenantId, plan, amount строкой рублей, ISO-даты.
 * T2 — GET /platform/invoices: сид-данные (demo-shaurma: 2 PAID + PENDING;
 *      costroma-grill: PENDING), фильтры tenantId/status, мета пагинации, 422 на мусор.
 * T3 — PATCH :id/status: PAST_DUE не трогает даты периода; CANCELLED ≠ отмена тенанта
 *      (тенант остаётся ACTIVE); восстановление ACTIVE; 404/422.
 * T4 — POST :id/renew: период +30д от max(now, currentPeriodEnd), ACTIVE,
 *      nextBillingAt = новый конец периода; PENDING-инвойс появляется в списке;
 *      аудит subscription.renewed + outbox-событие.
 * T5 — доступ: токен владельца точки → 403.
 */
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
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
const DAY = 24 * 3_600_000;

let app: INestApplication;
let adminToken: string;
/** Снимок подписки demo-shaurma из T1 (id, tenantId, amount, даты). */
let demoSub: { id: string; tenantId: string; amount: string; currentPeriodEnd: string; nextBillingAt: string };

function http(): request.Agent {
  return request(app.getHttpServer());
}

function auth(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

interface SubscriptionRow {
  id: string;
  tenantId: string;
  tenantSlug: string;
  tenantName: string;
  plan: string;
  amount: string;
  status: string;
  currentPeriodEnd: string;
  nextBillingAt: string;
}

describe('платформенные подписки и инвойсы (B-SA2, e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();

    const login = await http().post(`${API}/auth/login`).send({ email: 'admin@platform.local', password: PASSWORD }).expect(201);
    adminToken = (login.body as { data: { accessToken: string } }).data.accessToken;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('T1: список подписок — аддитивный id и joined-данные точки', async () => {
    const res = await http().get(`${API}/platform/subscriptions`).set(auth(adminToken)).expect(200);
    const rows = (res.body as { data: SubscriptionRow[] }).data;

    const demo = rows.find((r) => r.tenantSlug === 'demo-shaurma');
    const costroma = rows.find((r) => r.tenantSlug === 'costroma-grill');
    expect(demo, 'подписка demo-shaurma').toBeDefined();
    expect(costroma, 'подписка costroma-grill').toBeDefined();
    expect(demo!.id, 'id подписки present (для :id-операций)').toMatch(/^[0-9a-f-]{36}$/);
    expect(demo).toMatchObject({ plan: 'BUSINESS', amount: '4990.00', status: 'ACTIVE' });
    expect(costroma).toMatchObject({ plan: 'PREMIUM', amount: '9990.00' });
    expect(Number.isNaN(Date.parse(demo!.currentPeriodEnd))).toBe(false);
    expect(Number.isNaN(Date.parse(demo!.nextBillingAt))).toBe(false);

    demoSub = {
      id: demo!.id,
      tenantId: demo!.tenantId,
      amount: demo!.amount,
      currentPeriodEnd: demo!.currentPeriodEnd,
      nextBillingAt: demo!.nextBillingAt,
    };
  });

  it('T2: список инвойсов — сид-данные, фильтры, пагинация', async () => {
    // Сид: demo-shaurma — 2 PAID (прошлые периоды) + 1 PENDING (текущий).
    const paid = await http()
      .get(`${API}/platform/invoices`)
      .query({ tenantId: demoSub.tenantId, status: 'PAID', pageSize: 100 })
      .set(auth(adminToken))
      .expect(200);
    const paidBody = paid.body as { data: Array<{ amount: string; status: string; tenantSlug: string; paidAt: string | null }>; meta: { total: number } };
    expect(paidBody.data.length, 'сид: ≥2 PAID-инвойса demo-shaurma').toBeGreaterThanOrEqual(2);
    expect(paidBody.data.every((i) => i.status === 'PAID' && i.amount === demoSub.amount && i.tenantSlug === 'demo-shaurma')).toBe(true);
    expect(paidBody.data.every((i) => i.paidAt !== null)).toBe(true);
    expect(paidBody.meta.total).toBe(paidBody.data.length);

    const pending = await http()
      .get(`${API}/platform/invoices`)
      .query({ tenantId: demoSub.tenantId, status: 'PENDING' })
      .set(auth(adminToken))
      .expect(200);
    const pendingBody = pending.body as { data: Array<{ status: string; paidAt: string | null; provider: string }> };
    expect(pendingBody.data.length).toBeGreaterThanOrEqual(1);
    expect(pendingBody.data.every((i) => i.status === 'PENDING' && i.paidAt === null && i.provider === 'mock')).toBe(true);

    // costroma-grill: 1 PENDING от сида.
    const costromaSub = await http().get(`${API}/platform/subscriptions`).set(auth(adminToken)).expect(200);
    const costromaId = (costromaSub.body as { data: SubscriptionRow[] }).data.find((r) => r.tenantSlug === 'costroma-grill')!.tenantId;
    const costromaInv = await http()
      .get(`${API}/platform/invoices`)
      .query({ tenantId: costromaId, pageSize: 100 })
      .set(auth(adminToken))
      .expect(200);
    const costromaBody = costromaInv.body as { data: Array<{ tenantSlug: string; amount: string }> };
    expect(costromaBody.data.length, 'сид: инвойс costroma-grill').toBeGreaterThanOrEqual(1);
    expect(costromaBody.data.every((i) => i.tenantSlug === 'costroma-grill' && i.amount === '9990.00')).toBe(true);

    // Пагинация без фильтров.
    const page = await http().get(`${API}/platform/invoices`).query({ page: 1, pageSize: 2 }).set(auth(adminToken)).expect(200);
    const pageBody = page.body as { data: unknown[]; meta: { page: number; pageSize: number; total: number } };
    expect(pageBody.data.length).toBeLessThanOrEqual(2);
    expect(pageBody.meta).toMatchObject({ page: 1, pageSize: 2 });

    await http().get(`${API}/platform/invoices`).query({ status: 'REFUNDED' }).set(auth(adminToken)).expect(422);
    await http().get(`${API}/platform/invoices`).query({ tenantId: 'not-uuid' }).set(auth(adminToken)).expect(422);
  });

  it('T3: смена статуса — даты не трогаются, CANCELLED ≠ отмена тенанта', async () => {
    const pastDue = await http()
      .patch(`${API}/platform/subscriptions/${demoSub.id}/status`)
      .set(auth(adminToken))
      .send({ status: 'PAST_DUE' })
      .expect(200);
    const pastDueBody = pastDue.body as { data: SubscriptionRow };
    expect(pastDueBody.data.status).toBe('PAST_DUE');
    // Смена статуса не трогает даты периода (единственный сдвиг дат — renew).
    expect(pastDueBody.data.currentPeriodEnd).toBe(demoSub.currentPeriodEnd);
    expect(pastDueBody.data.nextBillingAt).toBe(demoSub.nextBillingAt);

    const cancelled = await http()
      .patch(`${API}/platform/subscriptions/${demoSub.id}/status`)
      .set(auth(adminToken))
      .send({ status: 'CANCELLED' })
      .expect(200);
    expect((cancelled.body as { data: SubscriptionRow }).data.status).toBe('CANCELLED');

    // CANCELLED у подписки НЕ отменяет тенант — отмена точки отдельна.
    const tenant = await http().get(`${API}/platform/tenants/${demoSub.tenantId}`).set(auth(adminToken)).expect(200);
    expect((tenant.body as { data: { status: string } }).data.status).toBe('ACTIVE');

    // Восстановление ACTIVE (чистое состояние для следующих тестов и прогонов).
    const active = await http()
      .patch(`${API}/platform/subscriptions/${demoSub.id}/status`)
      .set(auth(adminToken))
      .send({ status: 'ACTIVE' })
      .expect(200);
    expect((active.body as { data: SubscriptionRow }).data.status).toBe('ACTIVE');

    await http().patch(`${API}/platform/subscriptions/${randomUUID()}/status`).set(auth(adminToken)).send({ status: 'PAST_DUE' }).expect(404);
    await http().patch(`${API}/platform/subscriptions/not-uuid/status`).set(auth(adminToken)).send({ status: 'PAST_DUE' }).expect(422);
    await http().patch(`${API}/platform/subscriptions/${demoSub.id}/status`).set(auth(adminToken)).send({ status: 'SUSPENDED' }).expect(422);

    // Семантический аудит со before/after.
    const audit = await http()
      .get(`${API}/platform/audit`)
      .query({ tenantId: demoSub.tenantId, limit: 200 })
      .set(auth(adminToken))
      .expect(200);
    const actions = (audit.body as { data: Array<{ action: string }> }).data.map((a) => a.action);
    expect(actions).toContain('subscription.status_changed');
  });

  it('T4: продление — +30д от max(now, конец периода) и PENDING-инвойс', async () => {
    const before = await http().get(`${API}/platform/invoices`).query({ tenantId: demoSub.tenantId, status: 'PENDING', pageSize: 100 }).set(auth(adminToken)).expect(200);
    const pendingBefore = (before.body as { meta: { total: number } }).meta.total;

    const renewed = await http().post(`${API}/platform/subscriptions/${demoSub.id}/renew`).set(auth(adminToken)).expect(201);
    const body = renewed.body as { data: SubscriptionRow };
    expect(body.data.status).toBe('ACTIVE');
    expect(body.data.nextBillingAt).toBe(body.data.currentPeriodEnd);

    // Период +30д от max(now, previousEnd) — допускаем ±1ч на сетевые задержки.
    const prevEnd = Date.parse(demoSub.currentPeriodEnd);
    const base = Math.max(Date.now(), prevEnd);
    const newEnd = Date.parse(body.data.currentPeriodEnd);
    expect(newEnd).toBeGreaterThan(prevEnd);
    expect(newEnd).toBeGreaterThanOrEqual(base + 30 * DAY - 3_600_000);
    expect(newEnd).toBeLessThanOrEqual(base + 30 * DAY + 3_600_000);

    // Инвойс периода: PENDING, сумма = amountKopecks подписки, счётчик вырос на 1.
    const after = await http().get(`${API}/platform/invoices`).query({ tenantId: demoSub.tenantId, status: 'PENDING', pageSize: 100 }).set(auth(adminToken)).expect(200);
    const afterBody = after.body as { data: Array<{ amount: string; subscriptionId: string | null }>; meta: { total: number } };
    expect(afterBody.meta.total).toBe(pendingBefore + 1);
    const fresh = afterBody.data.find((i) => i.subscriptionId === demoSub.id && i.amount === demoSub.amount);
    expect(fresh, 'инвойс продления привязан к подписке').toBeDefined();

    // Аудит + outbox-событие (паритет changePlan: aggregateType=subscription).
    const audit = await http()
      .get(`${API}/platform/audit`)
      .query({ tenantId: demoSub.tenantId, limit: 200 })
      .set(auth(adminToken))
      .expect(200);
    const actions = (audit.body as { data: Array<{ action: string }> }).data.map((a) => a.action);
    expect(actions).toContain('subscription.renewed');

    const outbox = await db
      .select({ eventType: outboxEvents.eventType })
      .from(outboxEvents)
      .where(and(eq(outboxEvents.tenantId, demoSub.tenantId), eq(outboxEvents.aggregateType, 'subscription')));
    expect(outbox.map((e) => e.eventType)).toEqual(expect.arrayContaining(['subscription.renewed']));
  });

  it('T5: доступ — у владельца точки платформенных роутов нет', async () => {
    const ownerLogin = await http().post(`${API}/auth/login`).send({ email: 'owner@demo.local', password: PASSWORD }).expect(201);
    const ownerToken = (ownerLogin.body as { data: { accessToken: string } }).data.accessToken;
    await http().get(`${API}/platform/invoices`).set(auth(ownerToken)).expect(403);
    await http().patch(`${API}/platform/subscriptions/${demoSub.id}/status`).set(auth(ownerToken)).send({ status: 'PAST_DUE' }).expect(403);
  });
});