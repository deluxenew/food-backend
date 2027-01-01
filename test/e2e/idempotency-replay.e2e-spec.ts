/**
 * E2E: идемпотентность POST /orders (P2).
 * Инфра: docker compose up -d postgres redis. Данные: seed (demo-shaurma).
 *
 *  T1 — тот же ключ + то же тело: replay сохранённого ответа
 *       (тот же orderId и customerAccessToken);
 *  T2 — тот же ключ + другое тело → 409 IDEMPOTENCY_CONFLICT;
 *  T3 — ошибка хендлера освобождает ключ: ретрай с тем же ключом+телом
 *       повторяет исходную ошибку, а не получает 409 CONFLICT;
 *  T4 — конкурентная обработка: одновременно два запроса одного ключа →
 *       один создаёт заказ, второй получает 409 CONFLICT либо replay;
 *       после завершения повторный запрос отдаёт сохранённый ответ.
 *  T5 (S14) — два РАЗНЫХ авторизованных вызывающих, один ключ+тело →
 *       каждый получает СВОЙ заказ (cross-replay закрыт);
 *  T6 (S14) — анонимный + авторизованный, один ключ+тело → разные заказы
 *       (анон-скоуп отделён от скоупа токена);
 *  T7 (S14) — тот же вызывающий (тот же токен), ключ+тело → replay
 *       сохранённого ответа (легитимная идемпотентность сохранена);
 *  T8 (T03) — silent refresh МЕЖДУ ретраями: новый access-токен того же
 *       пользователя, тот же ключ+тело → replay сохранённого ответа
 *       (тот же заказ). Со скоупом sha256(Authorization) ретрай попадал в
 *       новый скоуп и создавал ДУБЛЬ заказа.
 */
import { randomInt, randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';

const API = '/api/v1';
const SLUG = 'demo-shaurma';

interface MenuResponse {
  data: Array<{ products: Array<{ id: string }> }>;
}

interface OrderResponse {
  data: { id: string; orderNumber: number; customerAccessToken?: string };
}

interface ErrorBody {
  error: { code: string };
}

interface AuthBody {
  data: { accessToken: string };
}

let app: INestApplication;
let productId: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

/** S3: refresh-токен живёт в httpOnly-cookie — достаём его из Set-Cookie. */
function refreshCookieOf(res: request.Response): string {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const cookie of list) {
    const match = /^refresh_token=([^;]+)/.exec(cookie);
    if (match) return decodeURIComponent(match[1]!);
  }
  throw new Error('Set-Cookie refresh_token не установлен');
}

function uniquePhone(): string {
  let digits = '';
  for (let i = 0; i < 10; i++) digits += String(randomInt(0, 10));
  return `+7${digits}`;
}

/** S14-фикстуры: реальные CUSTOMER-токены (customer-register, throttle 5/мин). */
async function registerCustomer(prefix: string): Promise<string> {
  const res = await http()
    .post(`${API}/auth/customer-register?tenant=${SLUG}`)
    .send({
      name: `S14 ${prefix}`,
      email: `s14-${prefix}-${randomUUID().replace(/-/g, '')}@example.com`,
      phone: uniquePhone(),
      password: 'Secret123!',
    })
    .expect(201);
  return (res.body as AuthBody).data.accessToken;
}

function createOrderRequest(key: string, id: string, quantity = 2, token?: string): request.Agent {
  const req = http()
    .post(`${API}/orders`)
    .set('X-Tenant-Slug', SLUG)
    .set('Idempotency-Key', key)
    .send({ orderType: 'TAKEAWAY', items: [{ productId: id, quantity }] });
  if (token) req.set('Authorization', `Bearer ${token}`);
  return req;
}

/**
 * Replay/ретрай с дожидаванием финализации ключа идемпотентности: ответ (или
 * освобождение ключа при ошибке хендлера) пишется в idempotency_keys асинхронно
 * — на res 'finish' fire-and-forget (см. idempotency.interceptor). Немедленный
 * повтор может попасть в окно финализации: 409 CONFLICT («уже обрабатывается»)
 * или IDEMPOTENCY_CONFLICT (устаревшая строка до COMMIT её DELETE) — это
 * документированная семантика интерцептора, а не дефект (в production окно
 * суб-миллисекундно, меньше сетевого RTT). Ретрай ограничен (~2 c, шаг 50 мс):
 * ассерты replay не зависят от таймингов CI (гонка красила T1/T3 в GitHub
 * Actions и была зелёной локально).
 */
async function createOrderSettled(key: string, id: string, quantity = 2, token?: string) {
  let res = await createOrderRequest(key, id, quantity, token);
  for (let attempt = 0; res.status === 409 && attempt < 39; attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    res = await createOrderRequest(key, id, quantity, token);
  }
  return res;
}

describe('идемпотентность POST /orders (e2e)', () => {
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

    const menuRes = await http().get(`${API}/menu`).set('X-Tenant-Slug', SLUG).expect(200);
    productId = (menuRes.body as MenuResponse).data[0]!.products[0]!.id;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('T1: повтор с тем же ключом и телом → replay сохранённого ответа', async () => {
    const key = randomUUID();
    const first = await createOrderRequest(key, productId).expect(201);
    const firstOrder = (first.body as OrderResponse).data;

    const second = await createOrderSettled(key, productId);
    expect(second.status).toBe(201);
    const secondOrder = (second.body as OrderResponse).data;

    // Replay: тот же заказ (id, номер, гостевой токен) — хендлер не выполнялся.
    expect(secondOrder.id).toBe(firstOrder.id);
    expect(secondOrder.orderNumber).toBe(firstOrder.orderNumber);
    expect(secondOrder.customerAccessToken).toBe(firstOrder.customerAccessToken);
  });

  it('T2: тот же ключ с другим телом → 409 IDEMPOTENCY_CONFLICT', async () => {
    const key = randomUUID();
    await createOrderRequest(key, productId).expect(201);

    // Другое тело (другой продукт/количество) при том же ключе — конфликт.
    const conflict = await createOrderRequest(key, productId, 3);
    expect(conflict.status).toBe(409);
    expect((conflict.body as ErrorBody).error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('T3: ошибка хендлера освобождает ключ — ретрай повторяет ошибку, не 409', async () => {
    const key = randomUUID();
    const badId = randomUUID(); // незнакомый productId → ошибка хендлера

    const failed = await createOrderRequest(key, badId).expect(422);
    expect((failed.body as ErrorBody).error.code).toBe('ORDER_NOT_AVAILABLE');

    // Ретрай с тем же ключом и телом: ключ освобождён → хендлер снова
    // выполняется, та же ошибка (а не 409 CONFLICT «уже обрабатывается»).
    const retry = await createOrderSettled(key, badId);
    expect(retry.status).toBe(422);
    expect((retry.body as ErrorBody).error.code).toBe('ORDER_NOT_AVAILABLE');

    // Ключ не залип и с телом первого запроса: валидный запрос с тем же ключом
    // проходит (без IDEMPOTENCY_CONFLICT) и создаёт заказ.
    const valid = await createOrderSettled(key, productId);
    expect(valid.status).toBe(201);
    expect((valid.body as OrderResponse).data.id).toBeTruthy();
  });

  it('T4: конкурентная обработка — один заказ, ответ 201 либо 409 CONFLICT', async () => {
    const key = randomUUID();

    // Два одновременных запроса (отдельные агенты).
    const [first, second] = await Promise.all([createOrderRequest(key, productId), createOrderRequest(key, productId)]);

    for (const res of [first, second]) {
      expect([201, 409]).toContain(res.status);
      if (res.status === 409) {
        expect((res.body as ErrorBody).error.code).toBe('CONFLICT');
      }
    }

    // Создан ровно один заказ: все 201-ответы волны — один orderId.
    const ids = [first, second]
      .filter((res) => res.status === 201)
      .map((res) => (res.body as OrderResponse).data.id);
    expect(new Set(ids).size).toBe(1);

    // После завершения повтор отдаёт сохранённый ответ (тот же orderId).
    const replay = await createOrderSettled(key, productId);
    expect(replay.status).toBe(201);
    expect((replay.body as OrderResponse).data.id).toBe(ids[0]);
  });

  it('T5 (S14): два разных вызывающих, один ключ+тело → каждый со СВОИМ заказом', async () => {
    const key = randomUUID();
    const tokenA = await registerCustomer('a');
    const tokenB = await registerCustomer('b');

    const a = await createOrderRequest(key, productId, 2, tokenA).expect(201);
    const b = await createOrderRequest(key, productId, 2, tokenB).expect(201);

    // Cross-replay закрыт: B не получил сохранённый ответ A — свой заказ.
    expect((b.body as OrderResponse).data.id).not.toBe((a.body as OrderResponse).data.id);
  });

  it('T6 (S14): анонимный + авторизованный, один ключ+тело → разные заказы', async () => {
    const key = randomUUID();
    const token = await registerCustomer('c');

    const anon = await createOrderRequest(key, productId).expect(201);
    const auth = await createOrderRequest(key, productId, 2, token).expect(201);

    // Анон-скоуп отделён от скоупа токена — ответ не replейится между ними.
    expect((auth.body as OrderResponse).data.id).not.toBe((anon.body as OrderResponse).data.id);
  });

  it('T7 (S14): тот же вызывающий (токен), ключ+тело → replay (идемпотентность сохранена)', async () => {
    const key = randomUUID();
    const token = await registerCustomer('d');

    const first = await createOrderRequest(key, productId, 2, token).expect(201);
    const again = await createOrderSettled(key, productId, 2, token);
    expect(again.status).toBe(201);

    expect((again.body as OrderResponse).data.id).toBe((first.body as OrderResponse).data.id);
    expect((again.body as OrderResponse).data.orderNumber).toBe((first.body as OrderResponse).data.orderNumber);
  });

  it('T8 (T03): silent refresh между ретраями → тот же заказ (replay, не дубль)', async () => {
    // Логин демо-owner (фикстура как в refresh-race e2e): access + refresh-cookie.
    const login = await http()
      .post(`${API}/auth/login`)
      .send({ email: 'owner@demo.local', password: 'ChangeMe123!' })
      .expect(201);
    const accessTokenA = (login.body as AuthBody).data.accessToken;
    const refreshToken = refreshCookieOf(login);

    const key = randomUUID();
    const first = await createOrderRequest(key, productId, 2, accessTokenA).expect(201);
    const firstOrder = (first.body as OrderResponse).data;

    // Silent refresh: новый access-токен ТОГО ЖЕ пользователя. iat — в
    // секундах: ждём >1 c, чтобы новый access-токен байтово отличался
    // (иначе скоуп sha256(Authorization) случайно совпал бы и тест не ловил
    // регрессию T03).
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const refreshed = await http()
      .post(`${API}/auth/refresh`)
      .set('X-Requested-With', 'e2e')
      .send({ refreshToken })
      .expect(201);
    const accessTokenB = (refreshed.body as AuthBody).data.accessToken;
    expect(accessTokenB).not.toBe(accessTokenA);

    // Ретрай с тем же ключом+телом, но НОВЫМ токеном: скоуп по userId
    // стабилен → replay сохранённого ответа (тот же заказ). Со старым
    // скоупом sha256(Authorization) здесь был бы ДУБЛЬ (иной orderId).
    const retry = await createOrderSettled(key, productId, 2, accessTokenB);
    expect(retry.status).toBe(201);
    const retryOrder = (retry.body as OrderResponse).data;
    expect(retryOrder.id).toBe(firstOrder.id);
    expect(retryOrder.orderNumber).toBe(firstOrder.orderNumber);
    expect(retryOrder.customerAccessToken).toBe(firstOrder.customerAccessToken);
  });
});