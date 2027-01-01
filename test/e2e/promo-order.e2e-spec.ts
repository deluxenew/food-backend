/**
 * E2E: промокод применяется к заказу — скидка пишется в orders.discount_kopecks,
 * total уменьшается, погашение и счётчик кода создаются.
 * Демо-данные: tenant demo-shaurma + реальный товар из меню.
 */
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const SCHEMA = 'tenant_demo_shaurma';
const PROMO_CODE = 'E2E50';

let app: INestApplication;
let tenantId: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

describe('Промокод в заказе (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();

    const rows = await db.execute(sql`SELECT id FROM public.tenants WHERE slug = ${SLUG} LIMIT 1`);
    tenantId = String((rows as unknown as { rows: Array<{ id: string }> }).rows[0]!.id);

    // Акция 50% + код E2E50 (идемпотентно: сначала чистим прошлый прогон).
    await db.execute(sql`DELETE FROM ${sql.raw(SCHEMA)}.promotions WHERE name = 'E2E PROMO'`);
    await db.execute(sql`
      WITH p AS (
        INSERT INTO ${sql.raw(SCHEMA)}.promotions (tenant_id, name, type, value, min_order_kopecks)
        VALUES (${tenantId}, 'E2E PROMO', 'PERCENT', 50, 0)
        RETURNING id
      )
      INSERT INTO ${sql.raw(SCHEMA)}.promo_codes (tenant_id, promotion_id, code)
      SELECT ${tenantId}, p.id, ${PROMO_CODE} FROM p
    `);
  });

  afterAll(async () => {
    await db.execute(sql`DELETE FROM ${sql.raw(SCHEMA)}.promotions WHERE name = 'E2E PROMO'`);
    await app?.close();
  });

  it('заказ с валидным промокодом получает скидку и уменьшенный итог', async () => {
    const menu = await http().get(`${API}/menu`).set('X-Tenant-Slug', SLUG).expect(200);
    const pid = (menu.body as { data: Array<{ products: Array<{ id: string }> }> }).data[0]!
      .products[0]!.id;

    const res = await http()
      .post(`${API}/orders`)
      .set('X-Tenant-Slug', SLUG)
      .set('Idempotency-Key', randomUUID())
      .send({
        orderType: 'TAKEAWAY',
        customerName: 'Промо Тест',
        items: [{ productId: pid, quantity: 3 }],
        promoCode: PROMO_CODE,
      })
      .expect(201);

    const orderId = (res.body as { data: { id: string } }).data.id;

    const rows = await db.execute(
      sql`SELECT subtotal_kopecks, discount_kopecks, total_kopecks FROM ${sql.raw(SCHEMA)}.orders WHERE id = ${orderId}`,
    );
    const order = (rows as unknown as { rows: Array<Record<string, string>> }).rows[0]!;
    const subtotal = Number(order.subtotal_kopecks);
    const discount = Number(order.discount_kopecks);
    const total = Number(order.total_kopecks);

    expect(subtotal).toBeGreaterThan(0);
    // 50% от subtotal (доставки для TAKEAWAY нет).
    expect(discount).toBe(Math.round(subtotal * 0.5));
    expect(total).toBe(subtotal - discount);

    const redemption = await db.execute(
      sql`SELECT count(*)::int AS c FROM ${sql.raw(SCHEMA)}.promo_redemptions r
          JOIN ${sql.raw(SCHEMA)}.promo_codes pc ON pc.id = r.promo_code_id
          WHERE pc.code = ${PROMO_CODE} AND r.order_id = ${orderId}`,
    );
    expect(
      Number((redemption as unknown as { rows: Array<{ c: number }> }).rows[0]!.c),
    ).toBe(1);
  });

  it('невалидный промокод → 422', async () => {
    const menu = await http().get(`${API}/menu`).set('X-Tenant-Slug', SLUG).expect(200);
    const pid = (menu.body as { data: Array<{ products: Array<{ id: string }> }> }).data[0]!
      .products[0]!.id;

    const res = await http()
      .post(`${API}/orders`)
      .set('X-Tenant-Slug', SLUG)
      .set('Idempotency-Key', randomUUID())
      .send({
        orderType: 'TAKEAWAY',
        items: [{ productId: pid, quantity: 1 }],
        promoCode: 'NOPE999',
      });
    expect(res.status).toBe(422);
  });
});
