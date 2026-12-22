/**
 * E2E: S3 — refresh-токен только в httpOnly-cookie + CSRF-защита.
 * Инфра: docker compose up -d postgres redis. Данные: seed (owner@demo.local).
 *
 * T1 — login: тело БЕЗ refreshToken; Set-Cookie refresh_token с HttpOnly;
 * T2 — refresh только по cookie (без тела) → 201 {accessToken}, новая cookie;
 * T3 — refresh без cookie и без тела → 401;
 * T4 — logout по cookie гасит family; предъявление старой cookie → TOKEN_REUSED;
 * T5 — CSRF: cookie-запрос БЕЗ X-Requested-With → 403 (refresh и logout);
 * T6 — CSRF: чужой Origin → 403; легитимный origin из whitelist → 201.
 */
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configuration } from '../../src/config/configuration';

const API = '/api/v1';
const PASSWORD = 'ChangeMe123!';
const EMAIL = 'owner@demo.local';

interface PairResponse {
  data: { accessToken: string; user: { email: string } };
}

interface ErrorBody {
  error: { code: string };
}

let app: INestApplication;

function http(): request.Agent {
  return request(app.getHttpServer());
}

/** Достаёт значение refresh_token из Set-Cookie ответа. */
function refreshCookieOf(res: request.Response): string {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const cookie of list) {
    const match = /^refresh_token=([^;]+)/.exec(cookie);
    if (match) return decodeURIComponent(match[1]!);
  }
  throw new Error('Set-Cookie refresh_token не установлен');
}

describe('S3: refresh-токен в httpOnly-cookie (e2e)', () => {
  beforeAll(async () => {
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

  it('T1: login — тело без refreshToken, cookie HttpOnly', async () => {
    const res = await http().post(`${API}/auth/login`).send({ email: EMAIL, password: PASSWORD }).expect(201);
    const data = (res.body as PairResponse).data;
    expect(data.accessToken).toBeTruthy();
    expect((res.body as { data: Record<string, unknown> }).data.refreshToken).toBeUndefined();

    const raw = res.headers['set-cookie'];
    const cookie = (Array.isArray(raw) ? raw : [raw ?? '']).find((c) => c.startsWith('refresh_token='));
    expect(cookie).toBeTruthy();
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(refreshCookieOf(res)).toBeTruthy();
  });

  it('T2: refresh только по cookie (без тела) → новая пара через cookie', async () => {
    const login = await http().post(`${API}/auth/login`).send({ email: EMAIL, password: PASSWORD }).expect(201);
    const token = refreshCookieOf(login);

    const refreshed = await http()
      .post(`${API}/auth/refresh`)
      .set('X-Requested-With', 'XMLHttpRequest')
      .set('Cookie', `refresh_token=${token}`)
      .expect(201);
    expect((refreshed.body as PairResponse).data.accessToken).toBeTruthy();
    expect((refreshed.body as { data: Record<string, unknown> }).data.refreshToken).toBeUndefined();

    const newToken = refreshCookieOf(refreshed);
    expect(newToken).not.toBe(token);
  });

  it('T3: refresh без cookie и без тела → 401', async () => {
    await http().post(`${API}/auth/refresh`).set('X-Requested-With', 'XMLHttpRequest').send({}).expect(401);
  });

  it('T4: logout по cookie гасит family → старая cookie даёт TOKEN_REUSED', async () => {
    const login = await http().post(`${API}/auth/login`).send({ email: EMAIL, password: PASSWORD }).expect(201);
    const token = refreshCookieOf(login);

    await http().post(`${API}/auth/logout`).set('X-Requested-With', 'XMLHttpRequest').set('Cookie', `refresh_token=${token}`).expect(201);

    const reused = await http()
      .post(`${API}/auth/refresh`)
      .set('X-Requested-With', 'XMLHttpRequest')
      .set('Cookie', `refresh_token=${token}`);
    expect(reused.status).toBe(401);
    expect((reused.body as ErrorBody).error.code).toBe('TOKEN_REUSED');
  });

  it('T5: CSRF — refresh по cookie БЕЗ X-Requested-With → 403', async () => {
    const login = await http().post(`${API}/auth/login`).send({ email: EMAIL, password: PASSWORD }).expect(201);
    const token = refreshCookieOf(login);

    const noMarker = await http().post(`${API}/auth/refresh`).set('Cookie', `refresh_token=${token}`);
    expect(noMarker.status).toBe(403);
    expect((noMarker.body as ErrorBody).error.code).toBe('FORBIDDEN');

    // Logout тоже защищён: cross-site POST без заголовка не гасит сессию.
    const noMarkerLogout = await http().post(`${API}/auth/logout`).set('Cookie', `refresh_token=${token}`);
    expect(noMarkerLogout.status).toBe(403);
  });

  it('T6: CSRF — refresh с чужим Origin (даже с заголовком) → 403; whitelist-origin → 201', async () => {
    const login = await http().post(`${API}/auth/login`).send({ email: EMAIL, password: PASSWORD }).expect(201);
    const token = refreshCookieOf(login);

    const evil = await http()
      .post(`${API}/auth/refresh`)
      .set('X-Requested-With', 'XMLHttpRequest')
      .set('Origin', 'https://evil.example')
      .set('Cookie', `refresh_token=${token}`);
    expect(evil.status).toBe(403);
    expect((evil.body as ErrorBody).error.code).toBe('FORBIDDEN');

    // Легитимный origin из whitelist (платформенный домен) проходит.
    const allowedOrigin = `https://${configuration().PLATFORM_DOMAIN}`;
    const okOrigin = await http()
      .post(`${API}/auth/refresh`)
      .set('X-Requested-With', 'XMLHttpRequest')
      .set('Origin', allowedOrigin)
      .set('Cookie', `refresh_token=${token}`)
      .expect(201);
    expect((okOrigin.body as PairResponse).data.accessToken).toBeTruthy();
  });
});