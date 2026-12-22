/**
 * E2E: S5 — brute-force-защита логина.
 * Инфра: docker compose up -d postgres redis. Данные: seed (owner@demo.local).
 *
 * T1 — per-identifier: 5 неверных паролей → 401; 6-я попытка (даже с верным
 *      паролем) → 429 RATE_LIMITED (lock 15 мин);
 * T2 — успешный вход сбрасывает счётчик неудач;
 * T3 — IP-троттлинг: >10 логинов/мин с одного IP → 429 на 11-м запросе.
 * Очистка: login:bruteforce:* и throttle:* (плюс setupFiles перед каждым файлом).
 */
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { redis } from '../../src/database/redis';
import {
  LOGIN_MAX_FAILURES,
  loginFailureIdentifier,
  loginFailureKey,
  loginLockKey,
} from '../../src/modules/auth/login-bruteforce';

const API = '/api/v1';
const EMAIL = 'owner@demo.local';
const PASSWORD = 'ChangeMe123!';

interface ErrorBody {
  error: { code: string };
}

let app: INestApplication;

function http(): request.Agent {
  return request(app.getHttpServer());
}

/** Удаляет ключи по SCAN-паттерну (очистка rate-limit состояния). */
async function clearKeys(pattern: string): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
    cursor = next;
    if (keys.length > 0) await redis.del(keys);
  } while (cursor !== '0');
}

describe('S5: brute-force защита логина (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
    await clearKeys('login:bruteforce:*');
    await clearKeys('throttle:*');
  });

  afterAll(async () => {
    await clearKeys('login:bruteforce:*');
    await clearKeys('throttle:*');
    await app?.close();
  });

  it('T1: 5 неудач → lock; 6-я попытка с ВЕРНЫМ паролем → 429 RATE_LIMITED', async () => {
    for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) {
      const res = await http().post(`${API}/auth/login`).send({ email: EMAIL, password: 'wrong-password' });
      expect(res.status).toBe(401);
      expect((res.body as ErrorBody).error.code).toBe('UNAUTHORIZED');
    }

    // Lock действует даже на верный пароль — перебор исчерпан.
    const locked = await http().post(`${API}/auth/login`).send({ email: EMAIL, password: PASSWORD });
    expect(locked.status).toBe(429);
    expect((locked.body as ErrorBody).error.code).toBe('RATE_LIMITED');

    // Снять lock, чтобы T2 мог логиниться (иначе lock пережил бы тест на 15 мин).
    const id = loginFailureIdentifier({ email: EMAIL });
    await redis.del(loginLockKey(id), loginFailureKey(id));
  });

  it('T2: успешный вход сбрасывает счётчик неудач', async () => {
    const id = loginFailureIdentifier({ email: EMAIL });

    const fail = await http().post(`${API}/auth/login`).send({ email: EMAIL, password: 'wrong-password' });
    expect(fail.status).toBe(401);
    expect(await redis.exists(loginFailureKey(id))).toBe(1);

    const ok = await http().post(`${API}/auth/login`).send({ email: EMAIL, password: PASSWORD }).expect(201);
    expect(ok.body).toBeTruthy();
    expect(await redis.exists(loginFailureKey(id))).toBe(0);
  });

  it('T3: IP-троттлинг — 11-й логин за минуту → 429 (10×401 до него)', async () => {
    await clearKeys('throttle:*');
    for (let i = 0; i < 10; i += 1) {
      const res = await http()
        .post(`${API}/auth/login`)
        .send({ email: `brute-${i}@e2e.invalid.test`, password: 'whatever' });
      expect(res.status).toBe(401);
    }
    const blocked = await http()
      .post(`${API}/auth/login`)
      .send({ email: 'brute-last@e2e.invalid.test', password: 'whatever' });
    expect(blocked.status).toBe(429);
    expect((blocked.body as ErrorBody).error.code).toBe('RATE_LIMITED');
  });
});
