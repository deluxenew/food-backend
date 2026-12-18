/**
 * E2E: customer-entry — захват аккаунта по одному знанию телефона закрыт (A1/A2, P0).
 * R1.2b: легаси-роут deprecated — всегда 410 GONE (гостевой вход только по OTP,
 * см. otp-entry.e2e-spec.ts). COALESCE-семантика upsertCustomerCard жива (A2)
 * и покрыта прямым вызовом хелпера.
 * Требует инфраструктуры: docker compose up -d postgres redis. Данные: seed (demo-shaurma).
 *
 *  T1 — легаси customer-entry → 410 GONE, токена нет (новый и парольный телефоны);
 *  T5 — upsertCustomerCard COALESCE: существующие имя/email НЕ затираются (A2).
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

describe('customer-entry: легаси закрыт (R1.2b, e2e)', () => {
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

  it('T1: customer-entry → 410 GONE для любого телефона, токена нет', async () => {
    const phone = randomPhone();
    await http()
      .post(`${API}/auth/customer-register?tenant=${SLUG}`)
      .send({ name: 'T1 Клиент', email: uniqueEmail('t1'), phone, password: PASSWORD })
      .expect(201);

    for (const target of [phone, randomPhone()]) {
      const res = await http()
        .post(`${API}/auth/customer-entry?tenant=${SLUG}`)
        .send({ name: 'Захватчик', phone: target });
      expect(res.status).toBe(410);
      expect((res.body as ErrorBody).error.code).toBe('GONE');
      expect((res.body as EntryResponse).data).toBeUndefined();
    }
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
