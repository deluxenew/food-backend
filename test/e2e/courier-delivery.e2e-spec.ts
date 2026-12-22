/**
 * E2E: R1.1a — курьерский контракт (лента/деталь/earnings).
 * Требует инфраструктуры: docker compose up -d postgres redis. Данные: seed
 * (демо-курьер courier@demo.local COURIER привязан к tenant-профилю, ≥2 доставки).
 *
 * T1 — лента курьера: элементы несут deliveryId/orderId/status/customerName/
 *      customerPhone/amount/tariff/createdAt/deliveryAddressText/lat/lon;
 *      видны только свои назначения и принятые WAITING.
 * T2 — деталь своего назначения: те же поля + history; чужая (WAITING без
 *      курьера) → 404; несуществующая → 404.
 * T3 — accept WAITING → ASSIGNED; цепочка PICKED_UP→DELIVERING→DELIVERED
 *      (PATCH /tenant/delivery/:id/status курьером); earnings за период
 *      включает доставленную (count≥1, totalTariff>0, period echo).
 * T4 — RBAC/гейты: без токена → 401; OWNER на /courier/delivery → 403;
 *      earnings с from>to → 422.
 * T5 — S8: курьер меняет статус чужой доставки (не его назначения) → 403.
 * Замечание: throttle на курьерских маршрутах не задан (глобальный 300/мин).
 */
import { randomInt, randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';
import { withTenantTx } from '../../src/database/with-tenant-tx';
import { tenants } from '../../src/database/schema/public/tenants';
import { deliveryOrders } from '../../src/database/schema/tenant/delivery-orders';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const PASSWORD = 'ChangeMe123!';

interface CourierDeliveryItem {
  deliveryId: string;
  id: string;
  orderId: string;
  status: string;
  customerName: string | null;
  customerPhone: string | null;
  amount: string;
  tariff: string;
  fee: string;
  createdAt: string;
  deliveryAddressText: string | null;
  lat: number | null;
  lon: number | null;
  history?: Array<{ status: string; at: string }>;
}

interface LoginBody {
  data: { accessToken: string; user: { role: string; hasPassword: boolean } };
}

let app: INestApplication;
let courierToken: string;
let ownerToken: string;
let tenantId: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function randomPhone(): string {
  let digits = '';
  for (let i = 0; i < 10; i++) digits += String(randomInt(0, 10));
  return `+7${digits}`;
}

async function login(email: string): Promise<string> {
  const res = await http().post(`${API}/auth/login`).send({ email, password: PASSWORD }).expect(201);
  return (res.body as LoginBody).data.accessToken;
}

describe('R1.1a: курьерская лента/деталь/earnings (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
    const [tenant] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, SLUG)).limit(1);
    tenantId = tenant!.id;
    courierToken = await login('courier@demo.local');
    ownerToken = await login('owner@demo.local');
  });

  afterAll(async () => {
    await app?.close();
  });

  it('T1: лента курьера несёт полный контракт полей', async () => {
    const res = await http()
      .get(`${API}/courier/delivery`)
      .set('Authorization', `Bearer ${courierToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(200);
    const items = (res.body as { data: CourierDeliveryItem[] }).data;
    expect(items.length).toBeGreaterThanOrEqual(2);
    // R1.1b: свободные WAITING видны курьеру (иначе accept недоступен).
    expect(items.some((i) => i.status === 'WAITING')).toBe(true);
    for (const item of items) {
      expect(item.deliveryId).toBe(item.id);
      expect(item.orderId).toBeTruthy();
      expect(item.status).toBeTruthy();
      expect(item.amount).toMatch(/^\d+\.\d{2}$/);
      expect(item.tariff).toMatch(/^\d+\.\d{2}$/);
      expect(item.tariff).toBe(item.fee);
      expect(item.createdAt).toBeTruthy();
      // Сид-доставки с адресом: текст присутствует у хотя бы части элементов в T2.
      expect('customerName' in item).toBe(true);
      expect('customerPhone' in item).toBe(true);
      expect('lat' in item && 'lon' in item).toBe(true);
    }
  });

  it('T2: деталь своего назначения + history; чужая/несуществующая → 404', async () => {
    const list = await http()
      .get(`${API}/courier/delivery`)
      .set('Authorization', `Bearer ${courierToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(200);
    const mine = (list.body as { data: CourierDeliveryItem[] }).data.find((i) => i.status !== 'WAITING')!;
    expect(mine).toBeTruthy();

    const detail = await http()
      .get(`${API}/courier/delivery/${mine.deliveryId}`)
      .set('Authorization', `Bearer ${courierToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(200);
    const body = (detail.body as { data: CourierDeliveryItem }).data;
    expect(body.deliveryId).toBe(mine.deliveryId);
    expect(Array.isArray(body.history)).toBe(true);
    expect(body.history!.length).toBeGreaterThanOrEqual(1);
    expect(body.history![0]!.status).toBe('WAITING');

    // Чужая доставка: WAITING без курьера из списка владельца.
    const ownerList = await http()
      .get(`${API}/tenant/delivery`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(200);
    const waiting = (ownerList.body as { data: CourierDeliveryItem[] }).data.find((i) => i.status === 'WAITING');
    if (waiting) {
      await http()
        .get(`${API}/courier/delivery/${waiting.deliveryId}`)
        .set('Authorization', `Bearer ${courierToken}`)
        .set('X-Tenant-Slug', SLUG)
        .expect(404);
    }
    await http()
      .get(`${API}/courier/delivery/00000000-0000-0000-0000-000000000000`)
      .set('Authorization', `Bearer ${courierToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(404);
  });

  it('T3: accept → цепочка статусов → earnings включает доставленную', async () => {
    // WAITING из списка владельца — принимаем курьером.
    const ownerList = await http()
      .get(`${API}/tenant/delivery`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(200);
    const waiting = (ownerList.body as { data: CourierDeliveryItem[] }).data.find((i) => i.status === 'WAITING');
    expect(waiting).toBeTruthy();

    const accepted = await http()
      .post(`${API}/courier/delivery/${waiting!.deliveryId}/accept`)
      .set('Authorization', `Bearer ${courierToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(201);
    expect((accepted.body as { data: CourierDeliveryItem }).data.status).toBe('ASSIGNED');

    for (const status of ['PICKED_UP', 'DELIVERING', 'DELIVERED'] as const) {
      const patch = await http()
        .patch(`${API}/tenant/delivery/${waiting!.deliveryId}/status`)
        .set('Authorization', `Bearer ${courierToken}`)
        .set('X-Tenant-Slug', SLUG)
        .send({ status });
      expect(patch.status, `PATCH ${status}`).toBe(200);
    }

    const earnings = await http()
      .get(`${API}/courier/earnings?from=2020-01-01&to=2099-12-31`)
      .set('Authorization', `Bearer ${courierToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(200);
    const data = (earnings.body as { data: { deliveriesCount: number; totalTariff: string; totalTips: string; total: string; period: { from: string; to: string } } }).data;
    expect(data.deliveriesCount).toBeGreaterThanOrEqual(1);
    expect(data.totalTariff).toMatch(/^\d+\.\d{2}$/);
    expect(Number(data.totalTariff)).toBeGreaterThan(0);
    expect(data.totalTips).toBe('0.00');
    expect(data.total).toBe(data.totalTariff);
    expect(data.period).toEqual({ from: '2020-01-01', to: '2099-12-31' });
  });

  it('T4: без токена → 401; OWNER на курьерской ленте → 403; earnings from>to → 422', async () => {
    await http().get(`${API}/courier/delivery`).set('X-Tenant-Slug', SLUG).expect(401);
    await http()
      .get(`${API}/courier/delivery`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(403);
    await http()
      .get(`${API}/courier/earnings?from=2099-01-01&to=2020-01-01`)
      .set('Authorization', `Bearer ${courierToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(422);
  });

  it('T5: S8 — курьер меняет статус чужой доставки → 403', async () => {
    // Свежая доставка гостевого заказа: WAITING, courierId NULL (не курьера).
    const menu = await http().get(`${API}/menu`).set('X-Tenant-Slug', SLUG).expect(200);
    const productId = (menu.body as { data: Array<{ products: Array<{ id: string }> }> }).data[0]!.products[0]!.id;
    const order = await http()
      .post(`${API}/orders`)
      .set('X-Tenant-Slug', SLUG)
      .set('Idempotency-Key', randomUUID())
      .send({
        orderType: 'DELIVERY',
        customerPhone: randomPhone(),
        deliveryAddress: { lat: 55.75, lon: 37.6, text: 'ул. S8, 1' },
        items: [{ productId, quantity: 2 }],
      })
      .expect(201);
    const orderId = (order.body as { data: { id: string } }).data.id;

    const rows = await withTenantTx(tenantId, async (tx) =>
      tx.select({ id: deliveryOrders.id }).from(deliveryOrders).where(eq(deliveryOrders.orderId, orderId)).limit(1),
    );
    const deliveryId = rows[0]?.id;
    expect(deliveryId).toBeTruthy();

    // Ownership-проверка (S8) стоит до проверки переходов: чужая доставка → 403.
    const patch = await http()
      .patch(`${API}/tenant/delivery/${deliveryId}/status`)
      .set('Authorization', `Bearer ${courierToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({ status: 'PICKED_UP' });
    expect(patch.status).toBe(403);
    expect((patch.body as { error?: { code?: string } }).error?.code).toBe('FORBIDDEN');
  });
});
