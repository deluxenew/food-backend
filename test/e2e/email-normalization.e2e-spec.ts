/**
 * E2E: S12 — нормализация email (trim + lowercase) и строгий throttle customer-register.
 * Требует инфраструктуры: docker compose up -d postgres redis.
 *
 * T1 — customer-register со смешанным регистром → email в БД/ответе lowercase;
 * T2 — повторная регистрация того же email в другом регистре → 409 (регистрация
 *      не обходится регистром);
 * T3/T4 — вход исходным смешанным регистром И lowercase → один аккаунт
 *      (регистронезависимый поиск, легаси-совместимость);
 * T5 — PATCH /auth/me: email нормализуется в ответе и в БД;
 * T6 — throttle customer-register 5/мин на IP: 6-я попытка → 429.
 * Замечание: счётчик throttle — на IP; запросов customer-register в файле ровно 6.
 */
import express from 'express';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { resetConfiguration } from '../../src/config/configuration';
import { db } from '../../src/database/connection';
import { users } from '../../src/database/schema/public/users';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const PASSWORD = 'Secret123!';
/** Уникальность на прогон: users persist между прогонами e2e (фиксированный email → 409 на втором прогоне). */
const RUN_ID = randomUUID().replace(/-/g, '').slice(0, 8);

interface ErrorBody {
  error: { code: string };
}

interface UserBody {
  data: {
    accessToken?: string;
    user: {
      id: string;
      email: string | null;
      phone: string | null;
    };
  };
}

let app: INestApplication;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function uniquePhone(): string {
  let digits = '';
  for (let i = 0; i < 10; i++) digits += String(Math.floor(Math.random() * 10));
  return `+7${digits}`;
}

describe('S12: нормализация email (e2e)', () => {
  beforeAll(async () => {
    // Throttle-счётчики Redis живут между прогонами — чистим (как в password-change e2e).
    const { redis } = await import('../../src/database/redis');
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'throttle:*', 'COUNT', 200);
      cursor = next;
      if (keys.length) await redis.del(keys);
    } while (cursor !== '0');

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

  it('T1: customer-register — email смешанного регистра хранится lowercase', async () => {
    const res = await http()
      .post(`${API}/auth/customer-register?tenant=${SLUG}`)
      .send({ name: 'Mixed Клиент', email: `Mixed-${RUN_ID}@Demo.Local`, phone: uniquePhone(), password: PASSWORD })
      .expect(201);
    const body = (res.body as UserBody).data;
    expect(body.user.email).toBe(`mixed-${RUN_ID}@demo.local`);

    const [row] = await db.select().from(users).where(eq(users.id, body.user.id));
    expect(row?.email).toBe(`mixed-${RUN_ID}@demo.local`);
  });

  it('T2: повторная регистрация того же email в другом регистре → 409', async () => {
    const res = await http()
      .post(`${API}/auth/customer-register?tenant=${SLUG}`)
      .send({ name: 'Dup Клиент', email: `MIXED-${RUN_ID}@demo.local`, phone: uniquePhone(), password: PASSWORD });
    expect(res.status).toBe(409);
    expect((res.body as ErrorBody).error.code).toBe('CONFLICT');
    expect((res.body as ErrorBody).error.message).toBe('Email уже зарегистрирован');
  });

  it('T3: вход исходным смешанным регистром работает (регистронезависимый поиск)', async () => {
    const res = await http()
      .post(`${API}/auth/login`)
      .send({ email: `Mixed-${RUN_ID}@Demo.Local`, password: PASSWORD });
    expect(res.status).toBe(201);
    expect((res.body as UserBody).data.user.email).toBe(`mixed-${RUN_ID}@demo.local`);
  });

  it('T4: вход lowercase — тот же аккаунт (не дублируется)', async () => {
    const res = await http()
      .post(`${API}/auth/login`)
      .send({ email: `mixed-${RUN_ID}@demo.local`, password: PASSWORD });
    expect(res.status).toBe(201);
    const rows = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, `mixed-${RUN_ID}@demo.local`));
    expect(rows).toHaveLength(1);
  });

  it('T5: PATCH /auth/me — email нормализуется (ответ и БД)', async () => {
    const reg = await http()
      .post(`${API}/auth/customer-register?tenant=${SLUG}`)
      .send({ name: 'Profile Клиент', email: `profile-${RUN_ID}@example.com`, phone: uniquePhone(), password: PASSWORD })
      .expect(201);
    const { accessToken } = (reg.body as UserBody).data;

    const res = await http()
      .patch(`${API}/auth/me`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ email: `UpD-${RUN_ID}@AtE.io`, currentPassword: PASSWORD })
      .expect(200);
    expect((res.body as UserBody).data.user.email).toBe(`upd-${RUN_ID}@ate.io`);

    const [row] = await db
      .select()
      .from(users)
      .where(eq(users.id, (reg.body as UserBody).data.user.id));
    expect(row?.email).toBe(`upd-${RUN_ID}@ate.io`);
  });

  it('T6: throttle customer-register — 5/мин на IP, 6-я попытка → 429', async () => {
    // В файле уже было 3 запроса customer-register (T1, T2, T5). Ещё 2 успешных (итого 5),
    // шестой → 429 RATE_LIMITED.
    for (let i = 0; i < 2; i++) {
      await http()
        .post(`${API}/auth/customer-register?tenant=${SLUG}`)
        .send({ name: `Flood ${i}`, email: `flood-${Date.now()}-${i}@example.com`, phone: uniquePhone(), password: PASSWORD })
        .expect(201);
    }
    const res = await http()
      .post(`${API}/auth/customer-register?tenant=${SLUG}`)
      .send({ name: 'Flood 9', email: `flood-${Date.now()}-9@example.com`, phone: uniquePhone(), password: PASSWORD });
    expect(res.status).toBe(429);
    expect((res.body as ErrorBody).error.code).toBe('RATE_LIMITED');
  });
});