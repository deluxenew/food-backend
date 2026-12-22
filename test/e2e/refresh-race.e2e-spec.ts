/**
 * E2E: гонка refresh-ротации (P1) — атомарный claim
 * (UPDATE ... WHERE revokedAt IS NULL RETURNING).
 * Инфра: docker compose up -d postgres redis. Данные: seed (owner@demo.local).
 *
 *  T1 — два одновременных refresh с одним токеном: ровно один 200,
 *       второй 401 TOKEN_INVALID (проигравший гонки; family НЕ гасится);
 *  T2 — новый токен победителя продолжает цепочку ротации (access + refresh);
 *  T3 — устаревший (уже ротированный) токен отклоняется TOKEN_INVALID;
 *  T4 — logout гасит family: предъявление погашенного токена → TOKEN_REUSED.
 */
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';

const API = '/api/v1';
const PASSWORD = 'ChangeMe123!';
const EMAIL = 'owner@demo.local';

interface PairResponse {
  data: { accessToken: string };
}

interface ErrorBody {
  error: { code: string };
}

interface MeResponse {
  data: { user: { email: string } };
}

let app: INestApplication;

function http(): request.Agent {
  return request(app.getHttpServer());
}

/** S3: refresh-токен живёт в httpOnly-cookie — достаём его из Set-Cookie. */
function refreshCookieOf(res: request.Response): string {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const cookie of list) {
    const match = /^refresh_token=([^;]+)/.exec(cookie);
    if (match) return decodeURIComponent(match[1]!);
  }
  throw new Error('Set-Cookie refresh_token не установлен');
}

async function loginPair(): Promise<{ accessToken: string; refreshToken: string }> {
  const res = await http().post(`${API}/auth/login`).send({ email: EMAIL, password: PASSWORD }).expect(201);
  return { accessToken: (res.body as PairResponse).data.accessToken, refreshToken: refreshCookieOf(res) };
}

describe('гонка refresh-ротации (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
    await app.listen(0);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('T1+T2: одновременный refresh — один победитель, второй TOKEN_INVALID; цепочка продолжается', async () => {
    const pair = await loginPair();

    // Два НЕзависимых запроса одновременно (отдельные агенты, не переиспользуемые).
    const [first, second] = await Promise.all([
      http().post(`${API}/auth/refresh`).set('X-Requested-With', 'e2e').send({ refreshToken: pair.refreshToken }),
      http().post(`${API}/auth/refresh`).set('X-Requested-With', 'e2e').send({ refreshToken: pair.refreshToken }),
    ]);

    // Победитель гонки получает 201 (дефолтный код для POST в Nest).
    const statuses = [first.status, second.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 401]);

    const winner = first.status === 201 ? first : second;
    const loser = first.status === 201 ? second : first;

    // Проигравший гонки: токен уже ротирован (replacedBy заполнен) —
    // family НЕ гасится, сессия победителя остаётся живой.
    expect((loser.body as ErrorBody).error.code).toBe('TOKEN_INVALID');

    // T2: победитель получает новую пару (refresh — в cookie); цепочка продолжается.
    const newToken = refreshCookieOf(winner);
    expect(newToken).toBeTruthy();
    expect(newToken).not.toBe(pair.refreshToken);

    // Новый access работает (email тот же).
    const meRes = await http().get(`${API}/auth/me`).set('Authorization', `Bearer ${(winner.body as PairResponse).data.accessToken}`).expect(200);
    expect((meRes.body as MeResponse).data.user.email).toBe(EMAIL);

    // Новый refresh ротруется дальше (вторая генерация цепочки).
    const rotatedRes = await http().post(`${API}/auth/refresh`).set('X-Requested-With', 'e2e').send({ refreshToken: newToken }).expect(201);
    expect(refreshCookieOf(rotatedRes)).not.toBe(newToken);
  });

  it('T3+T4: устаревший токен → TOKEN_INVALID; logout гасит family → TOKEN_REUSED', async () => {
    const pair = await loginPair();
    const refreshed = await http().post(`${API}/auth/refresh`).set('X-Requested-With', 'e2e').send({ refreshToken: pair.refreshToken }).expect(201);
    const currentToken = refreshCookieOf(refreshed);

    // Устаревший токен (уже ротирован, replacedBy заполнен): отклонение,
    // family жива — текущая пара продолжает работать.
    const stale = await http().post(`${API}/auth/refresh`).set('X-Requested-With', 'e2e').send({ refreshToken: pair.refreshToken });
    expect(stale.status).toBe(401);
    expect((stale.body as ErrorBody).error.code).toBe('TOKEN_INVALID');

    // Токен победителя ещё активен (family не пострадала от устаревшего предъявления).
    const stillWorks = await http().post(`${API}/auth/refresh`).set('X-Requested-With', 'e2e').send({ refreshToken: currentToken });
    expect(stillWorks.status).toBe(201);
    const afterLogoutToken = refreshCookieOf(stillWorks);

    // T4: logout гасит всю family.
    await http().post(`${API}/auth/logout`).set('X-Requested-With', 'e2e').send({ refreshToken: afterLogoutToken }).expect(201);

    // Предъявление погашенного токена — настоящий reuse → TOKEN_REUSED.
    const afterLogout = await http().post(`${API}/auth/refresh`).set('X-Requested-With', 'e2e').send({ refreshToken: afterLogoutToken });
    expect(afterLogout.status).toBe(401);
    expect((afterLogout.body as ErrorBody).error.code).toBe('TOKEN_REUSED');

    // И предъявление старого токена из той же family тоже отклоняется.
    const oldAfterLogout = await http().post(`${API}/auth/refresh`).set('X-Requested-With', 'e2e').send({ refreshToken: pair.refreshToken });
    expect(oldAfterLogout.status).toBe(401);
  });
});