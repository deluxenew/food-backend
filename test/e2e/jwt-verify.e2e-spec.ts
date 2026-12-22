/**
 * E2E: S9 — жёсткая верификация access-JWT (HS256 + issuer/audience).
 * T1 — легитимный токен из login → 200 (sign проставляет iss/aud);
 * T2 — тот же секрет, чужой issuer → 401;
 * T3 — алгоритм HS512 (alg-substitution) → 401.
 * Инфраструктура: postgres/redis (как у остальных e2e).
 */
import express from 'express';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { AppModule } from '../../src/app.module';
import { configuration } from '../../src/config/configuration';
import { JWT_AUDIENCE, JWT_ISSUER } from '../../src/common/auth/jwt-options';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const PASSWORD = 'ChangeMe123!';

let app: INestApplication;
let ownerToken: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

describe('S9: жёсткая верификация JWT (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
    const res = await http().post(`${API}/auth/login`).send({ email: 'owner@demo.local', password: PASSWORD }).expect(201);
    ownerToken = (res.body as { data: { accessToken: string } }).data.accessToken;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('T1: легитимный токен → 200', async () => {
    await http()
      .get(`${API}/tenant/delivery`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(200);
  });

  it('T2: чужой issuer (тот же секрет) → 401', async () => {
    const secret = configuration().JWT_ACCESS_SECRET;
    const token = jwt.sign(
      { sub: 'x', role: 'TENANT_OWNER', tenantId: null, email: null },
      secret,
      { issuer: 'evil-issuer', audience: JWT_AUDIENCE },
    );
    await http()
      .get(`${API}/tenant/delivery`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(401);
  });

  it('T3: алгоритм HS512 (alg-substitution) → 401', async () => {
    const secret = configuration().JWT_ACCESS_SECRET;
    const token = jwt.sign(
      { sub: 'x', role: 'TENANT_OWNER', tenantId: null, email: null },
      secret,
      { algorithm: 'HS512', issuer: JWT_ISSUER, audience: JWT_AUDIENCE },
    );
    await http()
      .get(`${API}/tenant/delivery`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(401);
  });
});