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
 */
import { randomUUID } from 'node:crypto';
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

let app: INestApplication;
let productId: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function createOrderRequest(key: string, id: string, quantity = 2): request.Agent {
  return http()
    .post(`${API}/orders`)
    .set('X-Tenant-Slug', SLUG)
    .set('Idempotency-Key', key)
    .send({ orderType: 'TAKEAWAY', items: [{ productId: id, quantity }] });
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

    const second = await createOrderRequest(key, productId).expect(201);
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
    const retry = await createOrderRequest(key, badId);
    expect(retry.status).toBe(422);
    expect((retry.body as ErrorBody).error.code).toBe('ORDER_NOT_AVAILABLE');

    // Ключ не залип и с телом первого запроса: валидный запрос с тем же ключом
    // проходит (без IDEMPOTENCY_CONFLICT) и создаёт заказ.
    const valid = await createOrderRequest(key, productId);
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
    const replay = await createOrderRequest(key, productId).expect(201);
    expect((replay.body as OrderResponse).data.id).toBe(ids[0]);
  });
});