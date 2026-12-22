/**
 * E2E: PATCH /auth/me — редактирование собственного профиля (B1).
 * Требует инфраструктуры: docker compose up -d postgres redis.
 * Токен — CUSTOMER (customer-register / customer-entry), любая роль работает.
 *
 * Проверяем:
 *  T1 — смена name (аккаунт С паролем) — без currentPassword → 200;
 *       user.name обновлён, hasPassword=true, role не изменилась;
 *  T2 — смена email без currentPassword → 401; с неверным currentPassword → 401;
 *  T3 — смена email с верным currentPassword → 200 (email обновлён);
 *       email, занятый другим аккаунтом → 409 CONFLICT {field:'email'};
 *  T4 — passwordless-гость меняет name+phone без пароля → 200 (hasPassword=false);
 *  T5 — пустое тело → 422 VALIDATION_ERROR («Нечего обновлять»);
 *  T6 — протолканный role в теле отбрасывается (strip) → роль осталась CUSTOMER.
 * Замечание: на эндпоинте throttle 10/мин — запросов в этом файле 8.
 */
import { randomInt, randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { resetConfiguration } from '../../src/config/configuration';

const API = '/api/v1';
const PASSWORD = 'ChangeMe123!';
const SLUG = 'demo-shaurma';

interface ErrorBody {
  error: { code: string; details?: { field?: string } };
}

interface UserBody {
  data: {
    accessToken?: string;
    user: {
      id: string;
      name: string;
      email: string | null;
      phone: string | null;
      role: string;
      hasPassword: boolean;
    };
  };
}

let app: INestApplication;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function randomPhone(): string {
  let digits = '';
  for (let i = 0; i < 10; i++) digits += String(randomInt(0, 10));
  return `+7${digits}`;
}

function uniqueEmail(prefix: string): string {
  return `${prefix}-${randomUUID().replace(/-/g, '')}@example.com`;
}

/** Регистрация клиента паролем + access-токен. */
async function registerCustomer(prefix: string): Promise<{ token: string; email: string; phone: string }> {
  const email = uniqueEmail(prefix);
  const phone = randomPhone();
  const res = await http()
    .post(`${API}/auth/customer-register?tenant=${SLUG}`)
    .send({ name: `${prefix} Клиент`, email, phone, password: PASSWORD })
    .expect(201);
  const body = res.body as UserBody;
  expect(body.data.user.role).toBe('CUSTOMER');
  expect(body.data.user.hasPassword).toBe(true);
  return { token: body.data.accessToken!, email, phone };
}

/** Гостевой вход (без пароля) + access-токен — через OTP (R1.2b). */
async function guestEntry(): Promise<{ token: string; phone: string }> {
  const phone = randomPhone();
  const email = `otp.${phone.replace(/\D/g, '')}@example.com`;
  const req = await http()
    .post(`${API}/auth/otp-request`)
    .send({ identifier: phone, tenant: SLUG, email })
    .expect(201);
  const code = (req.body as { data: { code?: string } }).data.code!;
  const res = await http()
    .post(`${API}/auth/otp-verify`)
    .send({ identifier: phone, code, tenant: SLUG, name: 'Гость E2E' })
    .expect(201);
  const body = res.body as UserBody;
  expect(body.data.user.hasPassword).toBe(false);
  return { token: body.data.accessToken!, phone };
}

describe('PATCH /auth/me — редактирование профиля (B1, e2e)', () => {
  beforeAll(async () => {
    // Throttle-счётчики RedisThrottlerStorage живут в Redis между прогонами
    // (TTL 60s + блок при превышении) — на лимите 10/мин накопленные хиты
    // давали 429 при повторных запусках e2e. Чистим счётчики всех throttle-
    // ключей (тестовый Redis; остальные спеки заметно ниже глобального 300/мин).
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

  // S12: на customer-register строгий лимит 5/мин на IP — регистрации здесь
  // ФИКСТУРЫ (по 1–2 на тест). Чистим throttle:* перед каждым тестом, чтобы
  // фикстурные регистрации не упирались в лимит (образец setupFiles).
  beforeEach(async () => {
    const { redis } = await import('../../src/database/redis');
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'throttle:*', 'COUNT', 200);
      cursor = next;
      if (keys.length) await redis.del(keys);
    } while (cursor !== '0');
  });

  it('T1: смена name у аккаунта С паролем — без currentPassword → 200', async () => {
    const { token } = await registerCustomer('pme-t1');

    const res = await http()
      .patch(`${API}/auth/me`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Новое имя' })
      .expect(200);

    const user = (res.body as UserBody).data.user;
    expect(user.name).toBe('Новое имя');
    expect(user.hasPassword).toBe(true);
    expect(user.role).toBe('CUSTOMER');
  });

  it('T2: смена email без currentPassword → 401; неверный пароль → 401', async () => {
    const { token, email } = await registerCustomer('pme-t2');

    // Без currentPassword.
    const noPass = await http()
      .patch(`${API}/auth/me`)
      .set('Authorization', `Bearer ${token}`)
      .send({ email: uniqueEmail('pme-t2b') })
      .expect(401);
    expect((noPass.body as ErrorBody).error.code).toBe('UNAUTHORIZED');

    // С неверным currentPassword.
    const wrong = await http()
      .patch(`${API}/auth/me`)
      .set('Authorization', `Bearer ${token}`)
      .send({ email: uniqueEmail('pme-t2c'), currentPassword: 'Wrong123!' })
      .expect(401);
    expect((wrong.body as ErrorBody).error.code).toBe('UNAUTHORIZED');

    // Профиль не изменился.
    const me = await http().get(`${API}/auth/me`).set('Authorization', `Bearer ${token}`).expect(200);
    expect((me.body as UserBody).data.user.email).toBe(email);
  });

  it('T3: смена email с верным currentPassword → 200; занятый email → 409 {field:email}', async () => {
    const { token } = await registerCustomer('pme-t3');
    const newEmail = uniqueEmail('pme-t3b');

    const ok = await http()
      .patch(`${API}/auth/me`)
      .set('Authorization', `Bearer ${token}`)
      .send({ email: newEmail, currentPassword: PASSWORD })
      .expect(200);
    expect((ok.body as UserBody).data.user.email).toBe(newEmail);

    // Email второго аккаунта занят → 409 CONFLICT с details.field.
    const { token: token2 } = await registerCustomer('pme-t3c');
    const conflict = await http()
      .patch(`${API}/auth/me`)
      .set('Authorization', `Bearer ${token2}`)
      .send({ email: newEmail, currentPassword: PASSWORD })
      .expect(409);
    const err = (conflict.body as ErrorBody).error;
    expect(err.code).toBe('CONFLICT');
    expect(err.details?.field).toBe('email');
  });

  it('T4: passwordless-гость меняет name+phone без пароля → 200 (hasPassword=false)', async () => {
    const { token, phone } = await guestEntry();
    const newPhone = randomPhone();

    const res = await http()
      .patch(`${API}/auth/me`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Гость переименован', phone: newPhone })
      .expect(200);

    const user = (res.body as UserBody).data.user;
    expect(user.name).toBe('Гость переименован');
    expect(user.phone).toBe(newPhone);
    expect(user.hasPassword).toBe(false);
    expect(phone).not.toBe(newPhone);
  });

  it('T5: пустое тело → 422 VALIDATION_ERROR', async () => {
    const { token } = await registerCustomer('pme-t5');

    const res = await http()
      .patch(`${API}/auth/me`)
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(422);
    expect((res.body as ErrorBody).error.code).toBe('VALIDATION_ERROR');
  });

  it('T6: протолканный role в теле отбрасывается (strip) → роль осталась CUSTOMER', async () => {
    const { token } = await registerCustomer('pme-t6');

    const res = await http()
      .patch(`${API}/auth/me`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Ролевой тест', role: 'SUPER_ADMIN', tenantId: randomUUID() })
      .expect(200);

    const user = (res.body as UserBody).data.user;
    expect(user.role).toBe('CUSTOMER');
    expect(user.name).toBe('Ролевой тест');
  });
});