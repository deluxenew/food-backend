/**
 * E2E: customer-entry — захват аккаунта по одному знанию телефона закрыт (A1/A2, P0).
 * Требует инфраструктуры: docker compose up -d postgres redis.
 * Данные: seed (demo-shaurma). Личности прогона — уникальные email/телефоны.
 *
 * Проверяем:
 *  T1 — парольный аккаунт: customerRegister → customerEntry с тем же телефоном
 *       → 401 UNAUTHORIZED, токена в ответе НЕТ (пароль не обходится);
 *  T2 — гость: customerEntry (новый телефон) → 201; повторный customerEntry
 *       с тем же телефоном → 409 CONFLICT, токена НЕТ;
 *  T3 — подмена email карточки: customerRegister(email A, phone P) →
 *       customerEntry(P, email B) → 401; customers.email карточки остался A
 *       (карточку не тронули);
 *  T4 — гость с email=null: повторный customerEntry(P2, email C) → 409;
 *       email карточки остался null;
 *  T5 — COALESCE-семантика upsertCustomerCard (прямой вызов хелпера):
 *       существующие имя/email НЕ затираются (включая email = null).
 */
import { randomInt, randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';
import { withTenantTx } from '../../src/database/with-tenant-tx';
import { tenants } from '../../src/database/schema/public/tenants';
import { customers } from '../../src/database/schema/tenant/customers';
import { upsertCustomerCard } from '../../src/modules/auth/customer-card';

const API = '/api/v1';
const PASSWORD = 'ChangeMe123!';
const SLUG = 'demo-shaurma';

interface ErrorBody {
  error: { code: string };
}

interface EntryResponse {
  data?: { accessToken?: string };
}

let app: INestApplication;
let demoTenantId = '';

function http(): request.Agent {
  return request(app.getHttpServer());
}

/** Уникальный телефон прогона (платформа: телефон уникален). */
function randomPhone(): string {
  let digits = '';
  for (let i = 0; i < 10; i++) digits += String(randomInt(0, 10));
  return `+7${digits}`;
}

function uniqueEmail(prefix: string): string {
  return `${prefix}-${randomUUID().replace(/-/g, '')}@example.com`;
}

/** Карточка клиента демо-тенанта по телефону (тенантовая БД — через withTenantTx). */
async function getCard(phone: string): Promise<{ name: string; email: string | null } | undefined> {
  return withTenantTx(demoTenantId, async (tx) => {
    const [row] = await tx
      .select({ name: customers.name, email: customers.email })
      .from(customers)
      .where(and(eq(customers.tenantId, demoTenantId), eq(customers.phone, phone)))
      .limit(1);
    return row;
  });
}

describe('customer-entry: захват аккаунта по телефону (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();

    const [tenant] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, SLUG)).limit(1);
    demoTenantId = tenant!.id;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('T1: телефон парольного аккаунта → 401, токена нет (A1)', async () => {
    const phone = randomPhone();
    const email = uniqueEmail('t1');

    await http()
      .post(`${API}/auth/customer-register?tenant=${SLUG}`)
      .send({ name: 'T1 Клиент', email, phone, password: PASSWORD })
      .expect(201);

    // Атака: знание телефона жертвы → customerEntry. Токен НЕ выдаётся.
    const res = await http()
      .post(`${API}/auth/customer-entry?tenant=${SLUG}`)
      .send({ name: 'Захватчик', phone })
      .expect(401);

    expect((res.body as ErrorBody).error.code).toBe('UNAUTHORIZED');
    expect((res.body as EntryResponse).data).toBeUndefined();
  });

  it('T2: повторный вход гостя → 409, токена нет (A1)', async () => {
    const phone = randomPhone();

    // Новый телефон: гость создаётся, токены выдаются (текущее поведение сохранено).
    const first = await http()
      .post(`${API}/auth/customer-entry?tenant=${SLUG}`)
      .send({ name: 'Гость T2', phone })
      .expect(201);
    expect((first.body as EntryResponse).data?.accessToken).toBeTruthy();

    // Повторный customerEntry с тем же телефоном: 409, токена НЕТ, карточка не тронута.
    const res = await http()
      .post(`${API}/auth/customer-entry?tenant=${SLUG}`)
      .send({ name: 'Другое имя', phone })
      .expect(409);

    expect((res.body as ErrorBody).error.code).toBe('CONFLICT');
    expect((res.body as EntryResponse).data).toBeUndefined();

    const card = await getCard(phone);
    expect(card?.name).toBe('Гость T2');
  });

  it('T3: email карточки не подменяется через customerEntry (A1+A2)', async () => {
    const phone = randomPhone();
    const emailA = uniqueEmail('t3a');

    await http()
      .post(`${API}/auth/customer-register?tenant=${SLUG}`)
      .send({ name: 'T3 Клиент', email: emailA, phone, password: PASSWORD })
      .expect(201);

    // Атака: customerEntry тем же телефоном с ДРУГИМ email → 401, карточка не тронута.
    const res = await http()
      .post(`${API}/auth/customer-entry?tenant=${SLUG}`)
      .send({ name: 'Подмена', phone, email: uniqueEmail('t3b') })
      .expect(401);
    expect((res.body as ErrorBody).error.code).toBe('UNAUTHORIZED');

    const card = await getCard(phone);
    expect(card?.email).toBe(emailA); // email карточки остался A — не перезаписан
    expect(card?.name).toBe('T3 Клиент');
  });

  it('T4: email гостя с null не заполняется чужим через customerEntry (A1+A2)', async () => {
    const phone = randomPhone();

    // Гость без email: карточка создана с email null.
    await http()
      .post(`${API}/auth/customer-entry?tenant=${SLUG}`)
      .send({ name: 'Гость T4', phone })
      .expect(201);

    // Повторный entry с чужим email → 409 (токена нет); email карточки остался null.
    const res = await http()
      .post(`${API}/auth/customer-entry?tenant=${SLUG}`)
      .send({ name: 'Другое', phone, email: uniqueEmail('t4') })
      .expect(409);
    expect((res.body as ErrorBody).error.code).toBe('CONFLICT');

    const card = await getCard(phone);
    expect(card?.email).toBeNull();
    expect(card?.name).toBe('Гость T4');
  });

  it('T5: upsertCustomerCard — COALESCE: существующие имя/email не затираются (A2)', async () => {
    const phone = randomPhone();
    const email1 = uniqueEmail('t5a');
    const email2 = uniqueEmail('t5b');

    // Первая запись: имя/email фиксируются.
    await upsertCustomerCard(demoTenantId, { name: 'Первое имя', phone, email: email1 });

    // Повторный upsert с другими данными: существующие поля НЕ затираются.
    await upsertCustomerCard(demoTenantId, { name: 'Второе имя', phone, email: email2 });
    let card = await getCard(phone);
    expect(card?.name).toBe('Первое имя');
    expect(card?.email).toBe(email1);

    // Upsert с email=null: существующий email НЕ затирается null'ом.
    await upsertCustomerCard(demoTenantId, { name: 'Третье имя', phone, email: null });
    card = await getCard(phone);
    expect(card?.name).toBe('Первое имя');
    expect(card?.email).toBe(email1);

    // Пустое поле заполняется: карточка без email → upsert с email заполняет его.
    const phone2 = randomPhone();
    await upsertCustomerCard(demoTenantId, { name: 'Без email', phone: phone2, email: null });
    await upsertCustomerCard(demoTenantId, { name: 'Другое имя', phone: phone2, email: email2 });
    const card2 = await getCard(phone2);
    expect(card2?.email).toBe(email2); // был null → заполнен
    expect(card2?.name).toBe('Без email'); // было задано → не перезаписано
  });
});