/**
 * E2E: T07 — OrderResponse содержит scheduledAt/tableId/tableLabel/promoCode.
 * Требует инфраструктуры: docker compose up -d postgres redis. Данные: seed.
 *
 * T1 — DINE_IN с валидным столом: tableId/tableLabel = данные стола из БД,
 *      scheduledAt/promoCode = null; те же поля в GET /orders/:id и GET /orders.
 * T2 — scheduledAt (предзаказ +1 час, UTC): возвращается ISO-дата.
 * T3 — заказ с промокодом: promoCode возвращается в ответе создания и в
 *      GET /orders/:id (источник — promo_redemptions, не колонка заказа).
 */
import { randomInt, randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const SCHEMA = 'tenant_demo_shaurma';
const PASSWORD = 'ChangeMe123!';
const PROMO_CODE = 'E2ET07';

let app: INestApplication;
let ownerToken: string;
const createdTableIds: string[] = [];

function http(): request.Agent {
  return request(app.getHttpServer());
}

function tenantHeader(): { 'X-Tenant-Slug': string } {
  return { 'X-Tenant-Slug': SLUG };
}

function auth(token: string) {
  return { Authorization: `Bearer ${token}`, 'X-Tenant-Slug': SLUG };
}

async function productId(): Promise<string> {
  const menu = await http().get(`${API}/menu`).set(tenantHeader()).expect(200);
  return (menu.body as { data: Array<{ products: Array<{ id: string }> }> }).data[0]!.products[0]!.id;
}

function randomPhone(): string {
  let digits = '';
  for (let i = 0; i < 10; i++) digits += String(randomInt(0, 10));
  return `+7${digits}`;
}

interface OrderFields {
  id: string;
  scheduledAt: string | null;
  tableId: string | null;
  tableLabel: string | null;
  promoCode: string | null;
}

describe('T07: OrderResponse — scheduledAt/tableId/tableLabel/promoCode (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
    ownerToken = (await http().post(`${API}/auth/login`).send({ email: 'owner@demo.local', password: PASSWORD }).expect(201))
      .body.data.accessToken;

    // Акция + код T07 (идемпотентно: чистим прошлый прогон).
    await db.execute(sql`DELETE FROM ${sql.raw(SCHEMA)}.promotions WHERE name = 'E2E T07 PROMO'`);
    const rows = await db.execute(sql`SELECT id FROM public.tenants WHERE slug = ${SLUG} LIMIT 1`);
    const tenantId = String((rows as unknown as { rows: Array<{ id: string }> }).rows[0]!.id);
    await db.execute(sql`
      WITH p AS (
        INSERT INTO ${sql.raw(SCHEMA)}.promotions (tenant_id, name, type, value, min_order_kopecks)
        VALUES (${tenantId}, 'E2E T07 PROMO', 'PERCENT', 10, 0)
        RETURNING id
      )
      INSERT INTO ${sql.raw(SCHEMA)}.promo_codes (tenant_id, promotion_id, code)
      SELECT ${tenantId}, p.id, ${PROMO_CODE} FROM p
    `);
  });

  afterAll(async () => {
    await db.execute(sql`DELETE FROM ${sql.raw(SCHEMA)}.promotions WHERE name = 'E2E T07 PROMO'`);
    for (const id of createdTableIds) {
      await db.execute(sql`DELETE FROM ${sql.raw(SCHEMA)}.tables WHERE id = ${id}`);
    }
    await app?.close();
  });

  it('T1: DINE_IN со столом — tableId/tableLabel из БД; поля есть в get/list', async () => {
    const pid = await productId();
    const tableRes = await http().post(`${API}/tenant/tables`).set(auth(ownerToken)).send({ label: 'E2E T07 Стол' }).expect(201);
    const table = (tableRes.body as { data: { id: string; label: string } }).data;
    createdTableIds.push(table.id);

    const created = await http()
      .post(`${API}/orders`)
      .set(tenantHeader())
      .set('Idempotency-Key', randomUUID())
      .send({
        orderType: 'DINE_IN',
        tableId: table.id,
        customerName: 'Гость',
        customerPhone: randomPhone(),
        items: [{ productId: pid, quantity: 3 }],
      })
      .expect(201);
    const data = (created.body as { data: OrderFields }).data;
    expect(data.tableId).toBe(table.id);
    expect(data.tableLabel).toBe(table.label);
    expect(data.scheduledAt).toBeNull();
    expect(data.promoCode).toBeNull();

    // GET /orders/:id — те же поля.
    const single = await http().get(`${API}/orders/${data.id}`).set(auth(ownerToken)).expect(200);
    const singleData = (single.body as { data: OrderFields }).data;
    expect(singleData.tableId).toBe(table.id);
    expect(singleData.tableLabel).toBe(table.label);
    expect(singleData.promoCode).toBeNull();

    // GET /orders (список) — поля присутствуют (data — массив заказов).
    const list = await http().get(`${API}/orders`).set(auth(ownerToken)).expect(200);
    const items = (list.body as { data: OrderFields[] }).data;
    const found = items.find((i) => i.id === data.id);
    expect(found).toBeDefined();
    expect(found!.tableId).toBe(table.id);
    expect(found!.tableLabel).toBe(table.label);
  });

  it('T2: предзаказ — scheduledAt возвращается ISO-датой', async () => {
    const pid = await productId();
    const scheduled = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const created = await http()
      .post(`${API}/orders`)
      .set(tenantHeader())
      .set('Idempotency-Key', randomUUID())
      .send({
        orderType: 'TAKEAWAY',
        scheduledAt: scheduled,
        customerName: 'Гость',
        customerPhone: randomPhone(),
        items: [{ productId: pid, quantity: 3 }],
      })
      .expect(201);
    const data = (created.body as { data: OrderFields }).data;
    expect(data.scheduledAt).not.toBeNull();
    expect(new Date(data.scheduledAt!).getTime()).toBe(new Date(scheduled).getTime());
  });

  it('T3: промокод — promoCode возвращается в создании и в GET /orders/:id', async () => {
    const pid = await productId();
    const created = await http()
      .post(`${API}/orders`)
      .set(tenantHeader())
      .set('Idempotency-Key', randomUUID())
      .send({
        orderType: 'TAKEAWAY',
        promoCode: PROMO_CODE,
        customerName: 'Гость',
        customerPhone: randomPhone(),
        items: [{ productId: pid, quantity: 3 }],
      })
      .expect(201);
    const data = (created.body as { data: OrderFields }).data;
    expect(data.promoCode).toBe(PROMO_CODE);

    // Источник — promo_redemptions (колонки promo_code в orders нет).
    const single = await http().get(`${API}/orders/${data.id}`).set(auth(ownerToken)).expect(200);
    expect((single.body as { data: OrderFields }).data.promoCode).toBe(PROMO_CODE);
  });
});