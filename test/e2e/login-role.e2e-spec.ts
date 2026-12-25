/**
 * E2E: вход через экран конкретной роли (expectedRole в POST /auth/login).
 * T1 — совпадающая роль → 201 и токен с той же ролью;
 * T2 — чужой экран → 403 FORBIDDEN, токен не выдаётся;
 * T3 — неизвестная роль → 422 VALIDATION_ERROR;
 * T4 — без expectedRole → 201 (обратная совместимость).
 * Инфраструктура: postgres/redis (как у остальных e2e).
 */
import express from 'express';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const PASSWORD = 'ChangeMe123!';
const CUSTOMER_EMAIL = 'role-login@demo.local';

let app: INestApplication;

function http(): request.Agent {
  return request(app.getHttpServer());
}

describe('Экран входа по роли (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
    // Клиент с паролем для проверки роли CUSTOMER (идемпотентно между прогонами).
    await http()
      .post(`${API}/auth/customer-register`)
      .set('X-Tenant-Slug', SLUG)
      .send({ name: 'Ролевый Клиент', email: CUSTOMER_EMAIL, phone: '+79009991122', password: PASSWORD });
  });

  afterAll(async () => {
    await app?.close();
  });

  it.each([
    ['SUPER_ADMIN', 'admin@platform.local'],
    ['TENANT_OWNER', 'owner@demo.local'],
    ['STAFF', 'staff@demo.local'],
    ['COURIER', 'courier@demo.local'],
    ['CUSTOMER', CUSTOMER_EMAIL],
  ])('T1: экран %s принимает своего пользователя', async (role, email) => {
    const res = await http()
      .post(`${API}/auth/login`)
      .send({ email, password: PASSWORD, expectedRole: role })
      .expect(201);
    expect((res.body as { data: { user: { role: string } } }).data.user.role).toBe(role);
  });

  it('T2: чужой экран входа → 403 FORBIDDEN без токена', async () => {
    const res = await http()
      .post(`${API}/auth/login`)
      .send({ email: 'staff@demo.local', password: PASSWORD, expectedRole: 'TENANT_OWNER' })
      .expect(403);
    expect((res.body as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    expect(res.body.data).toBeUndefined();
  });

  it('T3: неизвестная роль → 422 VALIDATION_ERROR', async () => {
    const res = await http()
      .post(`${API}/auth/login`)
      .send({ email: 'owner@demo.local', password: PASSWORD, expectedRole: 'HACKER' })
      .expect(422);
    expect((res.body as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
  });

  it('T4: вход без expectedRole остаётся рабочим', async () => {
    await http().post(`${API}/auth/login`).send({ email: 'owner@demo.local', password: PASSWORD }).expect(201);
  });
});
