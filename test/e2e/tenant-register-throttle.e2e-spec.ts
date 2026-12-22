/**
 * E2E: S6 — саморегистрация тенанта: IP-троттлинг 3/час.
 * Инфра: docker compose up -d postgres redis. Данные: seed (слаг demo-shaurma занят).
 *
 * T1 — 4-я регистрация за час → 429 RATE_LIMITED (первые 3 — 409 «слаг занят»,
 *      но троттлер считает все запросы к роуту, не только успешные);
 * T2 — успешная регистрация уникальным slug'ом → 201 (троттлинг не мешает
 *      легитимному потоку; счётчик сбрасывается между тестами).
 * Очистка: созданные tenant+user+schema; rate-limit ключи (плюс setupFiles).
 */
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';
import { redis } from '../../src/database/redis';
import { tenants, users } from '../../src/database/schema/public/index';

const API = '/api/v1';
const TAKEN_SLUG = 'demo-shaurma'; // занят сидом → 409, но запрос засчитан троттлером

interface ErrorBody {
  error: { code: string };
}

interface RegisterBody {
  data: { accessToken: string; user: { email: string }; tenantId: string };
}

let app: INestApplication;

function http(): request.Agent {
  return request(app.getHttpServer());
}

async function clearKeys(pattern: string): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
    cursor = next;
    if (keys.length > 0) await redis.del(keys);
  } while (cursor !== '0');
}

/** Созданные в T2 сироты удаляются (идемпотентно; user раньше tenant — FK). */
async function cleanupCreated(email: string, tenantId: string | null, schemaName: string | null): Promise<void> {
  await db.delete(users).where(eq(users.email, email));
  if (tenantId) await db.delete(tenants).where(eq(tenants.id, tenantId));
  if (schemaName) await db.execute(sql.raw(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`));
}

describe('S6: троттлинг саморегистрации тенанта (e2e)', () => {
  const email = `s6-${Date.now()}@e2e.invalid.test`;
  const slug = `e2e-s6-${Date.now()}`;
  const schemaName = `tenant_${slug.replace(/-/g, '_')}`;
  let createdTenantId: string | null = null;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
    await clearKeys('throttle:*');
  });

  afterAll(async () => {
    await cleanupCreated(email, createdTenantId, schemaName);
    await clearKeys('throttle:*');
    await clearKeys('login:bruteforce:*');
    await app?.close();
  });

  it('T1: 4-я регистрация за час → 429 (первые 3 запроса засчитаны, даже с 409)', async () => {
    for (let i = 0; i < 3; i += 1) {
      const res = await http()
        .post(`${API}/auth/register`)
        .send({
          email: `taken-${i}-${Date.now()}@e2e.invalid.test`,
          password: 'Secret123!',
          name: 'Владелец',
          tenant: { name: 'Точка', slug: TAKEN_SLUG },
        });
      expect(res.status).toBe(409);
      expect((res.body as ErrorBody).error.code).toBe('CONFLICT');
    }

    const blocked = await http()
      .post(`${API}/auth/register`)
      .send({
        email: `taken-last-${Date.now()}@e2e.invalid.test`,
        password: 'Secret123!',
        name: 'Владелец',
        tenant: { name: 'Точка', slug: TAKEN_SLUG },
      });
    expect(blocked.status).toBe(429);
    expect((blocked.body as ErrorBody).error.code).toBe('RATE_LIMITED');
  });

  it('T2: успешная регистрация уникальным slug → 201 (после сброса счётчика)', async () => {
    await clearKeys('throttle:*');

    const res = await http()
      .post(`${API}/auth/register`)
      .send({ email, password: 'Secret123!', name: 'Владелец', tenant: { name: 'Точка S6', slug } })
      .expect(201);

    const data = (res.body as RegisterBody).data;
    expect(data.accessToken).toBeTruthy();
    expect(data.user.email).toBe(email);
    createdTenantId = data.tenantId;
    expect(createdTenantId).toBeTruthy();
  });
});
