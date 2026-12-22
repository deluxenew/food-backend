/**
 * E2E: S13 — агрегированный лимит OTP-перебора (15 неудач/час на identifier → 429).
 * Требует инфраструктуры: docker compose up -d postgres redis.
 *
 * T1 — накопление: 3 свежих кода × 5 неверных verify (per-code лимит 5 на код)
 *      → агрегированный счётчик 15; per-code 429-сообщения сохранены.
 * T2 — после лимита ЛЮБА проверка (даже валидный неиспользованный код) → 429
 *      агрегированным сообщением (гейт стоит ДО чтения кода). Накопление через
 *      три кода доказывает: запрос нового кода НЕ сбрасывает счётчик.
 * T3 — ниже лимита: 1 неудача + верный код → 201 (ложных блокировок нет).
 *
 * Замечание: роутный IP-throttle verify/request (10/мин, ключ per-route+IP) —
 * инфраструктура, не предмет теста: T1 делает 15 проверок за минуту, поэтому
 * throttle:* чистится перед КАЖДЫМ вызовом (образец otp-entry e2e).
 * Счётчики otp:verify-fail:* — предмет теста, не чистятся между тестами
 * (identifier уникален на тест).
 */
import { randomInt, randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { resetConfiguration } from '../../src/config/configuration';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const WRONG_CODE = '000000';

interface ErrorBody {
  error: { code: string; message: string };
}

interface OtpData {
  code?: string;
}

interface UserBody {
  data: { accessToken?: string; user: { id: string } };
}

let app: INestApplication;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function uniquePhone(): string {
  let digits = '';
  for (let i = 0; i < 10; i++) digits += String(randomInt(0, 10));
  return `+7${digits}`;
}

function uniqueEmail(prefix: string): string {
  return `${prefix}-${randomUUID().replace(/-/g, '')}@example.com`;
}

/** Сброс роутных throttle-счётчиков (10/мин на IP) — инфраструктурный шум. */
async function clearRouteThrottle(): Promise<void> {
  const { redis } = await import('../../src/database/redis');
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'throttle:*', 'COUNT', 200);
    cursor = next;
    if (keys.length) await redis.del(keys);
  } while (cursor !== '0');
}

async function requestCode(identifier: string, email?: string): Promise<OtpData> {
  await clearRouteThrottle();
  const res = await http()
    .post(`${API}/auth/otp-request`)
    .send({ identifier, tenant: SLUG, ...(email ? { email } : {}) })
    .expect(201);
  return (res.body as { data: OtpData }).data;
}

async function verifyCode(identifier: string, code: string, name?: string) {
  await clearRouteThrottle();
  return http()
    .post(`${API}/auth/otp-verify`)
    .send({ identifier, code, tenant: SLUG, ...(name ? { name } : {}) });
}

describe('S13: агрегированный лимит OTP-проверок (e2e)', () => {
  beforeAll(async () => {
    // S13-счётчики и роутные throttle — транзитное состояние, чистим.
    const { redis } = await import('../../src/database/redis');
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'otp:verify-fail:*', 'COUNT', 200);
      cursor = next;
      if (keys.length) await redis.del(keys);
    } while (cursor !== '0');
    await clearRouteThrottle();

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

  it('T1: 3 кода × 5 неверных → агрегированные 15 неудач; per-code лимит сохранён', async () => {
    const phone = uniquePhone();
    // Новому гостю по телефону нужен email-канал кода (S1: без канала — 422).
    const email = uniqueEmail('s13-t1');

    for (let codeIdx = 0; codeIdx < 3; codeIdx++) {
      const issued = await requestCode(phone, email);
      expect(issued.code).toMatch(/^\d{6}$/);

      for (let attempt = 0; attempt < 5; attempt++) {
        const res = await verifyCode(phone, WRONG_CODE);
        if (attempt < 4) {
          expect(res.status).toBe(401);
          expect((res.body as ErrorBody).error.code).toBe('UNAUTHORIZED');
        } else {
          // 5-я неудача на код — per-code лимит (сообщение сохранено).
          expect(res.status).toBe(429);
          expect((res.body as ErrorBody).error.code).toBe('RATE_LIMITED');
          expect((res.body as ErrorBody).error.message).toBe('Исчерпаны попытки ввода кода. Запросите новый код.');
        }
      }
    }
  });

  it('T2: после 15 неудач — ЛЮБА проверка → 429 (даже валидный неиспользованный код)', async () => {
    const phone = uniquePhone();
    const email = uniqueEmail('s13-t2');
    // Накопить 15 неудач (3 кода × 5, как в T1, на другом identifier).
    // Между кодами счётчик НЕ сбрасывается — это и есть суть S13.
    let lastCode = WRONG_CODE;
    for (let codeIdx = 0; codeIdx < 3; codeIdx++) {
      const issued = await requestCode(phone, email);
      lastCode = issued.code!;
      for (let attempt = 0; attempt < 5; attempt++) {
        await verifyCode(phone, WRONG_CODE);
      }
    }

    // Агрегированный лимит: проверка ДО чтения кода — валидный код тоже
    // отклоняется 429 (иначе здесь был бы 201 — создание гостя).
    const res = await verifyCode(phone, lastCode);
    expect(res.status).toBe(429);
    expect((res.body as ErrorBody).error.code).toBe('RATE_LIMITED');
    expect((res.body as ErrorBody).error.message).toBe('Слишком много неудачных проверок кода — попробуйте позже');
  });

  it('T3: ниже лимита — 1 неудача + верный код → 201 (ложных блокировок нет)', async () => {
    const phone = uniquePhone();
    const issued = await requestCode(phone, uniqueEmail('s13-t3'));

    const wrong = await verifyCode(phone, issued.code === WRONG_CODE ? '111111' : WRONG_CODE);
    expect(wrong.status).toBe(401);

    const ok = await verifyCode(phone, issued.code!, 'S13 Гость');
    expect(ok.status).toBe(201);
    expect((ok.body as UserBody).data.accessToken).toBeDefined();
  });
});