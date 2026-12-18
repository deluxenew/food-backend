/**
 * E2E: R1.2b — OTP-вход клиента (request/verify), customer-entry deprecated (410).
 * Требует инфраструктуры: docker compose up -d postgres redis. Данные: seed.
 * Код в ответе — только mock-окружение (NODE_ENV=test в e2e), как в password-reset mock.
 *
 * T1 — новый гость по телефону+email: request(email) → неверный код 401 →
 *      верный → токены CUSTOMER без пароля; повторное использование кода → 422.
 * T2 — телефон парольного аккаунта: verify → 401 (вход с паролем).
 * T3 — привязанный Telegram: request → channel telegram → verify → те же токены.
 * T4 — лимит попыток: 5 неверных → 429, верный код после лимита → 429.
 * T5 — истёкший код (прямая вставка в БД) → 422; без tenant в verify → 422.
 * T6 — customer-entry (легаси) → 410 GONE.
 */
import { randomInt, randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';
import { users } from '../../src/database/schema/public/users';
import { otpCodes } from '../../src/database/schema/public/otp-codes';
import { hashOtpCode } from '../../src/modules/auth/otp-code';
import { resetConfiguration } from '../../src/config/configuration';
import { eq } from 'drizzle-orm';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const PASSWORD = 'ChangeMe123!';

interface OtpRequestBody {
  data: { channel: string; expiresAt: string; code?: string };
}
interface AuthBody {
  data: {
    accessToken: string;
    user: { id: string; role: string; hasPassword: boolean; phone: string | null; email: string | null };
  };
}
interface ErrorBody {
  error: { code: string; message: string };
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

async function requestCode(identifier: string, email?: string): Promise<OtpRequestBody['data']> {
  const res = await http()
    .post(`${API}/auth/otp-request`)
    .send({ identifier, tenant: SLUG, ...(email ? { email } : {}) })
    .expect(201);
  return (res.body as OtpRequestBody).data;
}

async function verify(identifier: string, code: string, name?: string) {
  return http()
    .post(`${API}/auth/otp-verify`)
    .send({ identifier, code, tenant: SLUG, ...(name ? { name } : {}) });
}

async function clearThrottle(): Promise<void> {
  const { redis } = await import('../../src/database/redis');
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'throttle:*', 'COUNT', 200);
    cursor = next;
    if (keys.length) await redis.del(keys);
  } while (cursor !== '0');
}

describe('R1.2b: OTP-вход клиента (e2e)', () => {
  beforeAll(async () => {
    await clearThrottle();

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

  it('T1: новый гость — код по email, неверный 401, верный → токены, повтор → 422', async () => {
    const phone = randomPhone();
    const email = uniqueEmail('otp-t1');
    const issued = await requestCode(phone, email);
    expect(issued.channel).toBe('email');
    expect(issued.expiresAt).toBeTruthy();
    expect(issued.code).toMatch(/^\d{6}$/);
    const code = issued.code!;
    const wrong = code === '000000' ? '111111' : '000000';

    const bad = await verify(phone, wrong);
    expect(bad.status).toBe(401);

    const ok = await verify(phone, code, 'OTP Гость');
    expect(ok.status).toBe(201);
    const data = (ok.body as AuthBody).data;
    expect(data.accessToken).toBeTruthy();
    expect(data.user.role).toBe('CUSTOMER');
    expect(data.user.hasPassword).toBe(false);
    expect(data.user.phone).toBe(phone);

    const reuse = await verify(phone, code);
    expect(reuse.status).toBe(422);
  });

  it('T2: телефон парольного аккаунта → verify 401 (вход с паролем)', async () => {
    const phone = randomPhone();
    const email = uniqueEmail('otp-t2');
    await http()
      .post(`${API}/auth/customer-register?tenant=${SLUG}`)
      .send({ name: 'Парольный Клиент', email, phone, password: PASSWORD })
      .expect(201);

    const issued = await requestCode(phone);
    expect(issued.channel).toBe('email');
    const res = await verify(phone, issued.code!);
    expect(res.status).toBe(401);
    expect((res.body as ErrorBody).error.code).toBe('UNAUTHORIZED');
  });

  it('T3: привязанный Telegram → channel telegram, verify → токены того же гостя', async () => {
    const phone = randomPhone();
    const email = uniqueEmail('otp-t3');
    const first = await requestCode(phone, email);
    const created = await verify(phone, first.code!, 'TG Гость');
    expect(created.status).toBe(201);
    const userId = (created.body as AuthBody).data.user.id;

    // Симулируем привязку бота: chatId в БД (бот consume покрыт telegram-link e2e).
    await db.update(users).set({ telegramChatId: 'chat-otp-1' }).where(eq(users.id, userId));

    const second = await requestCode(phone);
    expect(second.channel).toBe('telegram');
    const again = await verify(phone, second.code!);
    expect(again.status).toBe(201);
    expect((again.body as AuthBody).data.user.id).toBe(userId);
  });

  it('T4: 5 неверных попыток → 429; верный код после лимита → 429', async () => {
    const phone = randomPhone();
    const email = uniqueEmail('otp-t4');
    const issued = await requestCode(phone, email);
    const wrong = issued.code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) {
      const res = await verify(phone, wrong);
      expect(res.status).toBe(401);
    }
    const fifth = await verify(phone, wrong);
    expect(fifth.status).toBe(429);
    const correct = await verify(phone, issued.code!);
    expect(correct.status).toBe(429);
  });

  it('T5: истёкший код → 422; verify без tenant → 422', async () => {
    await clearThrottle(); // IP-throttle verify (10/мин) исчерпан предыдущими тестами
    const phone = randomPhone();
    await db.insert(otpCodes).values({
      identifier: phone,
      codeHash: hashOtpCode('123456', 'salt-e2e'),
      codeSalt: 'salt-e2e',
      channel: 'email',
      purpose: 'customer_entry',
      expiresAt: new Date(Date.now() - 60_000),
    });
    const expired = await verify(phone, '123456');
    expect(expired.status).toBe(422);

    const noTenant = await http()
      .post(`${API}/auth/otp-verify`)
      .send({ identifier: phone, code: '123456' });
    expect(noTenant.status).toBe(422);
  });

  it('T6: легаси customer-entry → 410 GONE', async () => {
    const res = await http()
      .post(`${API}/auth/customer-entry?tenant=${SLUG}`)
      .send({ name: 'Легаси', phone: randomPhone() });
    expect(res.status).toBe(410);
    expect((res.body as ErrorBody).error.code).toBe('GONE');
  });
});
