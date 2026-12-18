/**
 * E2E: атомарная синхронизация карточки customers при PATCH /auth/me (B2).
 * Требует инфраструктуры: docker compose up -d postgres redis.
 *
 * Проверяем:
 *  T7 — смена телефона у клиента С ИСТОРИЕЙ заказов: карточка переносится на
 *       новый phone (тот же id строки), name/email синхронизированы, счётчики
 *       ordersCount/totalSpentKopecks/lastOrderAt/addresses СОХРАНЕНЫ, строки
 *       orders с customerId не изменились (история заказов цела);
 *  T8 — новый phone занят карточкой в тенанте (сида) → 409 {field:'phone'};
 *       профиль и карточки НЕ изменены (атомарность: rollback);
 *  T9 — легаси (карточки нет): смена name → 200, карточка создаётся с нулевыми
 *       счётчиками.
 *
 * «История заказов» T7 моделируется напрямую в тенантовой схеме (счётчики
 * карточки + строка orders): сид создаёт карточки клиентов БЕЗ аккаунтов
 * public.users, поэтому войти как сид-клиент нельзя — история выставляется
 * через SQL до сценария. Seed-карточки (телефоны без аккаунтов) используются
 * в T8 как «занятый» телефон для конфликта.
 */
import { randomInt } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { and, eq, sql } from 'drizzle-orm';
import { AppModule } from '../../src/app.module';
import { resetConfiguration } from '../../src/config/configuration';
import { db } from '../../src/database/connection';
import { withTenantTx } from '../../src/database/with-tenant-tx';
import { tenants } from '../../src/database/schema/public/tenants';
import { users } from '../../src/database/schema/public/users';
import { customers } from '../../src/database/schema/tenant/customers';
import { orders } from '../../src/database/schema/tenant/orders';

const API = '/api/v1';
const SLUG = 'demo-shaurma';

interface ErrorBody {
  error: { code: string; details?: { field?: string } };
}

interface UserBody {
  data: {
    accessToken?: string;
    user: { id: string; name: string; email: string | null; phone: string | null; role: string; hasPassword: boolean };
  };
}

interface CardRow {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  ordersCount: number;
  totalSpentKopecks: number;
  lastOrderAt: Date | null;
  addresses: unknown;
}

let app: INestApplication;
let tenantId: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function randomPhone(): string {
  let digits = '';
  for (let i = 0; i < 10; i++) digits += String(randomInt(0, 10));
  return `+7${digits}`;
}

/** Гостевой вход (без пароля) + access-токен + id пользователя — через OTP (R1.2b). */
async function guestEntry(name = 'Гость B2'): Promise<{ token: string; phone: string; userId: string }> {
  const phone = randomPhone();
  const email = `otp.${phone.replace(/\D/g, '')}@example.com`;
  const req = await http()
    .post(`${API}/auth/otp-request`)
    .send({ identifier: phone, tenant: SLUG, email })
    .expect(201);
  const code = (req.body as { data: { code?: string } }).data.code!;
  const res = await http()
    .post(`${API}/auth/otp-verify`)
    .send({ identifier: phone, code, tenant: SLUG, name })
    .expect(201);
  const body = res.body as UserBody;
  expect(body.data.user.hasPassword).toBe(false);
  return { token: body.data.accessToken!, phone, userId: body.data.user.id };
}

/** Карточка клиента по телефону (тенантовая схема). */
async function findCard(phone: string): Promise<CardRow | null> {
  return withTenantTx(tenantId, async (tx) => {
    const rows = await tx
      .select()
      .from(customers)
      .where(and(eq(customers.tenantId, tenantId), eq(customers.phone, phone)))
      .limit(1);
    return rows[0] ?? null;
  });
}

describe('PATCH /auth/me — синхронизация карточки клиента (B2, e2e)', () => {
  beforeAll(async () => {
    // Throttle-счётчики Redis переживают прогоны (10/мин на updateMe) — чистим.
    const { redis } = await import('../../src/database/redis');
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'throttle:*', 'COUNT', 200);
      cursor = next;
      if (keys.length) await redis.del(keys);
    } while (cursor !== '0');

    const [tenant] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, SLUG)).limit(1);
    expect(tenant).toBeDefined();
    tenantId = tenant!.id;

    process.env.SMTP_ENABLED = 'false';
    resetConfiguration();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('T7: смена phone у клиента с историей заказов — карточка перенесена, счётчики и заказы целы', async () => {
    const { token, phone, userId } = await guestEntry('История Клиент');

    // История заказов (моделируется в тенантовой схеме): счётчики карточки +
    // строка orders. Seed-карточки без аккаунтов, поэтому выставляем напрямую.
    const lastOrderAt = new Date(Date.now() - 3_600_000);
    const addresses = [{ text: 'ул. Тест, д. 5' }];
    const orderId = await withTenantTx(tenantId, async (tx) => {
      const [card] = await tx
        .select({ id: customers.id })
        .from(customers)
        .where(and(eq(customers.tenantId, tenantId), eq(customers.phone, phone)))
        .limit(1);
      expect(card).toBeDefined();
      await tx
        .update(customers)
        .set({ ordersCount: 3, totalSpentKopecks: 250_000, lastOrderAt, addresses })
        .where(eq(customers.id, card!.id));
      const [{ maxNumber }] = await tx
        .select({ maxNumber: sql<number>`COALESCE(MAX(${orders.orderNumber}), 0)` })
        .from(orders)
        .where(eq(orders.tenantId, tenantId));
      const [order] = await tx
        .insert(orders)
        .values({
          tenantId,
          orderNumber: maxNumber + 1,
          customerId: card!.id,
          orderType: 'TAKEAWAY',
          subtotalKopecks: 12_000,
          totalKopecks: 12_000,
        })
        .returning({ id: orders.id });
      return order!.id;
    });

    const cardBefore = await findCard(phone);
    expect(cardBefore).not.toBeNull();
    expect(cardBefore!.ordersCount).toBe(3);

    // Смена телефона (гость, без пароля).
    const newPhone = randomPhone();
    const res = await http()
      .patch(`${API}/auth/me`)
      .set('Authorization', `Bearer ${token}`)
      .send({ phone: newPhone })
      .expect(200);
    expect((res.body as UserBody).data.user.phone).toBe(newPhone);

    // Карточка перенесена: тот же id, новый phone, счётчики сохранены.
    const cardAfter = await findCard(newPhone);
    expect(cardAfter).not.toBeNull();
    expect(cardAfter!.id).toBe(cardBefore!.id);
    expect(cardAfter!.ordersCount).toBe(3);
    expect(cardAfter!.totalSpentKopecks).toBe(250_000);
    expect(cardAfter!.lastOrderAt?.getTime()).toBe(lastOrderAt.getTime());
    expect(cardAfter!.addresses).toEqual(addresses);
    expect(cardAfter!.name).toBe('История Клиент');
    expect(cardAfter!.email).toBeNull();
    // Старого телефона в карточках нет.
    expect(await findCard(phone)).toBeNull();

    // История заказов не изменилась: заказ тот же, привязан к тому же id карточки.
    const ordersAfter = await withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .select({ id: orders.id, customerId: orders.customerId })
        .from(orders)
        .where(and(eq(orders.tenantId, tenantId), eq(orders.customerId, cardBefore!.id)));
      return rows;
    });
    expect(ordersAfter).toHaveLength(1);
    expect(ordersAfter[0]!.id).toBe(orderId);
    expect(userId).toBeTruthy();
  });

  it('T8: новый phone занят карточкой в тенанте → 409 {field:phone}; ничего не изменено', async () => {
    const { token, phone } = await guestEntry('Конфликт Клиент');

    // Телефон сид-карточки БЕЗ аккаунта public.users (глобальная уникальность
    // проходит, конфликтует только карточка тенанта).
    const busyPhone = await withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .select({ phone: customers.phone })
        .from(customers)
        .where(eq(customers.tenantId, tenantId))
        .limit(20);
      for (const row of rows) {
        if (row.phone === phone) continue;
        const taken = await db.select({ id: users.id }).from(users).where(eq(users.phone, row.phone)).limit(1);
        if (taken.length === 0) return row.phone;
      }
      return null;
    });
    expect(busyPhone).not.toBeNull();
    const busyCardBefore = await findCard(busyPhone!);
    expect(busyCardBefore).not.toBeNull();

    const res = await http()
      .patch(`${API}/auth/me`)
      .set('Authorization', `Bearer ${token}`)
      .send({ phone: busyPhone })
      .expect(409);
    const err = (res.body as ErrorBody).error;
    expect(err.code).toBe('CONFLICT');
    expect(err.details?.field).toBe('phone');

    // Атомарность: профиль не изменён, обе карточки на месте.
    const me = await http().get(`${API}/auth/me`).set('Authorization', `Bearer ${token}`).expect(200);
    expect((me.body as UserBody).data.user.phone).toBe(phone);
    expect(await findCard(phone)).not.toBeNull();
    const busyCardAfter = await findCard(busyPhone!);
    expect(busyCardAfter).not.toBeNull();
    expect(busyCardAfter!.id).toBe(busyCardBefore!.id);
    expect(busyCardAfter!.name).toBe(busyCardBefore!.name);
  });

  it('T9: легаси (карточки нет) — смена name → 200, карточка создана с нулевыми счётчиками', async () => {
    const { token, phone } = await guestEntry('Легаси Клиент');

    // Симуляция легаси: карточка удалена, аккаунт есть.
    await withTenantTx(tenantId, async (tx) => {
      await tx
        .delete(customers)
        .where(and(eq(customers.tenantId, tenantId), eq(customers.phone, phone)));
    });
    expect(await findCard(phone)).toBeNull();

    const res = await http()
      .patch(`${API}/auth/me`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Легаси переименован' })
      .expect(200);
    expect((res.body as UserBody).data.user.name).toBe('Легаси переименован');

    const card = await findCard(phone);
    expect(card).not.toBeNull();
    expect(card!.name).toBe('Легаси переименован');
    expect(card!.ordersCount).toBe(0);
    expect(card!.totalSpentKopecks).toBe(0);
    expect(card!.lastOrderAt).toBeNull();
    expect(card!.addresses).toEqual([]);
  });
});