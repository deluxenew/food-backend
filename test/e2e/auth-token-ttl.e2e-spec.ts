/**
 * E2E: T14.8 — TTL-контракт: expiresIn (секунды access-токена) в ответах
 * auth login/refresh. Источник — env JWT_ACCESS_TTL (дефолт '15m' = 900 с).
 * Инфра: docker compose up -d postgres redis. Данные: seed (owner@demo.local).
 *
 *  T1 — POST /auth/login: data.expiresIn — положительное целое число секунд
 *       (дефолт backend: 900);
 *  T2 — POST /auth/refresh: data.expiresIn присутствует (ротация семьи);
 *  T3 — register (аддитивно): ответ содержит expiresIn (новый owner).
 */
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { AppModule } from '../../src/app.module';

const API = '/api/v1';
const PASSWORD = 'ChangeMe123!';
const EMAIL = 'owner@demo.local';

interface DataBody {
  data: Record<string, unknown>;
}

let app: INestApplication;
/** Slug созданного в T3 тенанта (для уборки — e2e гоняются против dev-БД). */
const registerSlug = `ttl-${randomUUID().slice(0, 8)}`;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function expectTtlSeconds(value: unknown): void {
  expect(typeof value).toBe('number');
  expect(Number.isInteger(value)).toBe(true);
  expect(value as number).toBeGreaterThan(0);
}

describe('TTL-контракт auth (T14.8, e2e)', () => {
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
    // Уборка T3: тенант + owner удалены (e2e против dev-БД; без очистки
    // public.tenants обрастает тенантами между прогонами). Best-effort.
    const url = process.env.DATABASE_URL;
    if (!url) return;
    const client = new Client({ connectionString: url });
    try {
      await client.connect();
      const schema = `tenant_${registerSlug.replaceAll('-', '_')}`;
      await client.query(`UPDATE public.users SET "tenantId" = NULL WHERE "tenantId" IN (SELECT id FROM public.tenants WHERE slug = $1)`, [registerSlug]);
      await client.query(`DELETE FROM public.tenants WHERE slug = $1`, [registerSlug]);
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } catch {
      // Best-effort: уборка не должна ронять прогон (следующие спеки не зависят).
    } finally {
      await client.end().catch(() => {});
    }
  });

  it('T1: POST /auth/login — data.expiresIn (секунды; дефолт backend 900)', async () => {
    const res = await http().post(`${API}/auth/login`).send({ email: EMAIL, password: PASSWORD }).expect(201);
    const data = (res.body as DataBody).data;
    expectTtlSeconds(data.expiresIn);
    // Дефолт env (JWT_ACCESS_TTL не переопределён в .env e2e): 15 минут.
    expect(data.expiresIn).toBe(900);
  });

  it('T2: POST /auth/refresh — data.expiresIn после ротации', async () => {
    const login = await http().post(`${API}/auth/login`).send({ email: EMAIL, password: PASSWORD }).expect(201);
    const raw = login.headers['set-cookie'];
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    let refreshToken = '';
    for (const cookie of list) {
      const match = /^refresh_token=([^;]+)/.exec(cookie);
      if (match) refreshToken = decodeURIComponent(match[1]!);
    }
    expect(refreshToken).not.toBe('');
    const res = await http()
      .post(`${API}/auth/refresh`)
      .set('X-Requested-With', 'e2e')
      .send({ refreshToken })
      .expect(201);
    expectTtlSeconds((res.body as DataBody).data.expiresIn);
  });

  it('T3: POST /auth/register — аддитивный expiresIn у нового owner', async () => {
    const res = await http()
      .post(`${API}/auth/register`)
      .send({
        email: `${registerSlug}@example.local`,
        password: PASSWORD,
        name: 'TTL E2E',
        tenant: { slug: registerSlug, name: 'TTL E2E' },
      })
      .expect(201);
    expectTtlSeconds((res.body as DataBody).data.expiresIn);
  });
});
