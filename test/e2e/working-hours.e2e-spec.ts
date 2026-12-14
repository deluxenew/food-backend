/**
 * E2E: рабочие часы точки (M4). Требует инфраструктуры: docker compose up -d postgres redis.
 * Данные: seed (demo-shaurma, owner@demo.local, пароль ChangeMe123!).
 *
 * Контракт (api-contract.md): workingHours — массив окон [{day, open, close}];
 * пустой массив [] = круглосуточно. Заказ вне часов → 422 ORDER_NOT_AVAILABLE.
 *
 * Проверяем:
 *  T1 — расписание БЕЗ текущего дня (сегодня закрыт) → POST /orders 422 ORDER_NOT_AVAILABLE;
 *  T2 — workingHours = [] (24/7) → POST /orders 201;
 *  после всех тестов часы демо-точки возвращаются в [] (afterAll).
 *
 * Демонстрация «сейчас вне часов» строится от текущего дня недели в таймзоне
 * точки (Europe/Moscow): в расписание включаются все дни КРОМЕ сегодняшнего,
 * поэтому сегодня окна нет и заказ отклоняется вне зависимости от момента запуска.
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
const SLUG = 'demo-shaurma';
const TZ = 'Europe/Moscow';
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

interface MenuResponse {
  data: Array<{ products: Array<{ id: string }> }>;
}

interface OrderResponse {
  data: { id: string; orderNumber: number; version: number; status: string };
}

interface LoginResponse {
  data: { accessToken: string };
}

interface ErrorBody {
  error: { code: string };
}

interface WorkingWindow {
  day: string;
  open: string;
  close: string;
}

let app: INestApplication;
let ownerToken: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

/** День недели (mon..sun) в таймзоне точки — та же логика, что в working-hours.ts. */
function weekdayInTimezone(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hourCycle: 'h23' }).formatToParts(at);
  const weekday = parts.find((p) => p.type === 'weekday')?.value ?? '';
  return weekday.slice(0, 3).toLowerCase();
}

/** POST /orders с валидной позицией меню; статус asserts вызывающий тест. */
async function postOrder() {
  const menuRes = await http().get(`${API}/menu`).set('X-Tenant-Slug', SLUG).expect(200);
  const productId = (menuRes.body as MenuResponse).data[0]!.products[0]!.id;
  return http()
    .post(`${API}/orders`)
    .set('X-Tenant-Slug', SLUG)
    .set('Idempotency-Key', randomUUID())
    // quantity=2: сумма ≥ minOrder точки (300.00 в сее).
    .send({ orderType: 'TAKEAWAY', items: [{ productId, quantity: 2 }] });
}

/** Патч рабочих часов демо-точки (TENANT_OWNER). */
async function patchWorkingHours(workingHours: WorkingWindow[]): Promise<void> {
  await http()
    .patch(`${API}/tenant/settings`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .set('X-Tenant-Slug', SLUG)
    .send({ workingHours })
    .expect(200);
}

describe('рабочие часы точки (e2e)', () => {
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
    // Восстановление [] (24/7) ДО закрытия приложения — демо-точка остаётся
    // круглосуточной для последующих e2e-спеков, несмотря на результат тестов.
    try {
      if (app && ownerToken) await patchWorkingHours([]);
    } catch {
      // afterAll не должен ломать прогон, если восстановление не удалось.
    }
    await app?.close();
  });

  it('T1: сегодня вне расписания (день исключён) → POST /orders 422 ORDER_NOT_AVAILABLE', async () => {
    const today = weekdayInTimezone(new Date(), TZ);
    // Все дни КРОМЕ сегодняшнего, обычные окна 10:00–23:00 (без ночных). Сегодня
    // окна нет → вчерашнее окно не закрывает полночь → точка сейчас закрыта.
    const closedToday: WorkingWindow[] = DAYS.filter((d) => d !== today).map((day) => ({ day, open: '10:00', close: '23:00' }));
    await patchWorkingHours(closedToday);

    const res = await postOrder();
    expect(res.status).toBe(422);
    expect((res.body as ErrorBody).error.code).toBe('ORDER_NOT_AVAILABLE');
  });

  it('T2: workingHours = [] (24/7) → POST /orders 201', async () => {
    await patchWorkingHours([]);

    const res = await postOrder();
    expect(res.status).toBe(201);
    const order = (res.body as OrderResponse).data;
    expect(order.id).toBeTruthy();
    expect(order.status).toBe('CREATED');
  });
});