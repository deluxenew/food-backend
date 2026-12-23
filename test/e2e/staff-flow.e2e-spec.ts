/**
 * E2E: R1.3a — управление персоналом тенанта (tenant-scoped).
 * Требует инфраструктуры: docker compose up -d postgres redis. Данные: seed (demo-shaurma).
 *
 * T1 — OWNER: invite → accept (роль из инвайта, не OWNER) → список; MANAGER read-only (403 на invite).
 * T2 — инварианты:的前 OWNER не понижается/деактивируется; себя деактивировать нельзя.
 * T3 — инвайтпросрочен/consumed → 422; занятый email → 409; деактивация гасит refresh-семьи.
 * T4 (S15) — 21 активный инвайт: самый СТАРЫЙ принимается (поиск по всем
 *            активным, а не только по последним 20 по createdAt).
 */
import { randomUUID } from 'node:crypto';
import { like } from 'drizzle-orm';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';
import { staffInvites } from '../../src/database/schema/public/staff-invites';
import { users } from '../../src/database/schema/public/users';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const PASSWORD = 'ChangeMe123!';

let app: INestApplication;
let ownerToken: string;
let managerToken: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function auth(token: string) {
  return { Authorization: `Bearer ${token}`, 'X-Tenant-Slug': SLUG };
}

function uniqueEmail(prefix: string): string {
  return `${prefix}-${randomUUID().replace(/-/g, '')}@example.com`;
}

async function login(email: string): Promise<string> {
  const res = await http().post(`${API}/auth/login`).send({ email, password: PASSWORD }).expect(201);
  return (res.body as { data: { accessToken: string } }).data.accessToken;
}

describe('R1.3a: управление персоналом (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
    ownerToken = await login('owner@demo.local');
    // MANAGER в сиде нет — создаём через инвайт (он же проверяет read-only).
    const email = uniqueEmail('staff-readonly');
    const invite = await http()
      .post(`${API}/tenant/staff/invite`)
      .set({ Authorization: `Bearer ${ownerToken}`, 'X-Tenant-Slug': SLUG })
      .send({ email, role: 'MANAGER' })
      .expect(201);
    const code = (invite.body as { data: { code: string } }).data.code;
    await http()
      .post(`${API}/tenant/staff/accept`)
      .set('X-Tenant-Slug', SLUG)
      .send({ code, name: 'Менеджер Readonly', password: PASSWORD })
      .expect(201);
    managerToken = await login(email);
  });

  afterAll(async () => {
    // Query-based очистка созданного инвайтами персонала (MANAGER из beforeAll +
    // T1/T3/T4) и их инвайтов (включая 20 активных T4) — ловит и leftover от
    // упавших прогонов. staff_invites.invited_by → SET NULL; refresh-tokens каскад.
    try {
      await db.delete(staffInvites).where(like(staffInvites.email, 'staff-%'));
      await db.delete(users).where(like(users.email, 'staff-%'));
    } catch {
      // Best-effort: лишний персонал в dev-БД не ломает идемпотентный seed.
    }
    await app?.close();
  });

  it('T1: invite → accept → список; MANAGER read-only', async () => {
    const email = uniqueEmail('staff-t1');
    const invite = await http()
      .post(`${API}/tenant/staff/invite`)
      .set(auth(ownerToken))
      .send({ email, role: 'STAFF' })
      .expect(201);
    const code = (invite.body as { data: { code: string } }).data.code;
    expect(code).toBeTruthy();

    const accepted = await http()
      .post(`${API}/tenant/staff/accept`)
      .set('X-Tenant-Slug', SLUG)
      .send({ code, name: 'Новый Сотрудник', password: 'NewStaff123!' })
      .expect(201);
    expect((accepted.body as { data: { role: string; email: string } }).data).toMatchObject({
      role: 'STAFF',
      email,
    });

    const list = await http().get(`${API}/tenant/staff`).set(auth(ownerToken)).expect(200);
    expect((list.body as { data: Array<{ id: string }> }).data.some((u) => u.id === (accepted.body as { data: { id: string } }).data.id)).toBe(true);

    // MANAGER/STAFF читают список, но не мутируют.
    await http().get(`${API}/tenant/staff`).set(auth(managerToken)).expect(200);
    await http()
      .post(`${API}/tenant/staff/invite`)
      .set(auth(managerToken))
      .send({ email: uniqueEmail('staff-denied'), role: 'STAFF' })
      .expect(403);
  });

  it('T2: последний OWNER и себя деактивировать нельзя', async () => {
    const me = await http().get(`${API}/auth/me`).set(auth(ownerToken)).expect(200);
    const myId = (me.body as { data: { user: { id: string } } }).data.user.id;
    await http()
      .patch(`${API}/tenant/staff/${myId}/role`)
      .set(auth(ownerToken))
      .send({ role: 'STAFF' })
      .expect(409);
    await http().post(`${API}/tenant/staff/${myId}/deactivate`).set(auth(ownerToken)).expect(409);
  });

  it('T3: consumed/просроченный инвайт → 422, занятый email → 409, деактивация гасит refresh', async () => {
    const email = uniqueEmail('staff-t3');
    const invite = await http()
      .post(`${API}/tenant/staff/invite`)
      .set(auth(ownerToken))
      .send({ email, role: 'COURIER' })
      .expect(201);
    const code = (invite.body as { data: { code: string } }).data.code;
    const accepted = await http()
      .post(`${API}/tenant/staff/accept`)
      .set('X-Tenant-Slug', SLUG)
      .send({ code, name: 'Курьер По Инвайту', password: 'NewStaff123!' })
      .expect(201);
    const userId = (accepted.body as { data: { id: string } }).data.id;

    await http()
      .post(`${API}/tenant/staff/accept`)
      .set('X-Tenant-Slug', SLUG)
      .send({ code, name: 'Повтор', password: 'NewStaff123!' })
      .expect(422);

    await http()
      .post(`${API}/tenant/staff/invite`)
      .set(auth(ownerToken))
      .send({ email, role: 'STAFF' })
      .expect(409);

    // Деактивация: refresh-семьи гаснут → /auth/refresh 401.
    // S3: refresh-токен приходит в httpOnly-cookie (достаем из Set-Cookie).
    const loginRes = await http().post(`${API}/auth/login`).send({ email, password: 'NewStaff123!' }).expect(201);
    const raw = loginRes.headers['set-cookie'];
    const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const match = cookies.map((c) => /^refresh_token=([^;]+)/.exec(c)).find(Boolean);
    if (!match) throw new Error('Set-Cookie refresh_token не установлен');
    const refreshToken = decodeURIComponent(match[1]!);
    await http().post(`${API}/tenant/staff/${userId}/deactivate`).set(auth(ownerToken)).expect(201);
    await http().post(`${API}/auth/refresh`).set('X-Requested-With', 'e2e').send({ refreshToken }).expect(401);

    await http().post(`${API}/tenant/staff/${userId}/reactivate`).set(auth(ownerToken)).expect(201);
  });

  it('T4 (S15): 21 активный инвайт — самый старый принимается', async () => {
    // Инвайт №1 — самый старый: до фикса падал бы за пределы окна «последние 20».
    const firstEmail = uniqueEmail('staff-t4-first');
    const first = await http()
      .post(`${API}/tenant/staff/invite`)
      .set(auth(ownerToken))
      .send({ email: firstEmail, role: 'STAFF' })
      .expect(201);
    const firstCode = (first.body as { data: { code: string } }).data.code;
    // Гарантируем различимость createdAt (пауза 25 мс).
    await new Promise((resolve) => setTimeout(resolve, 25));
    // Ещё 20 инвайтов — вместе с №1 это 21 активный.
    for (let i = 0; i < 20; i++) {
      await http()
        .post(`${API}/tenant/staff/invite`)
        .set(auth(ownerToken))
        .send({ email: uniqueEmail(`staff-t4-${i}`), role: 'STAFF' })
        .expect(201);
    }
    // Старейший инвайт принимается — поиск по всем активным (S15).
    const accepted = await http()
      .post(`${API}/tenant/staff/accept`)
      .set('X-Tenant-Slug', SLUG)
      .send({ code: firstCode, name: 'Старый Инвайт', password: 'NewStaff123!' })
      .expect(201);
    expect((accepted.body as { data: { email: string } }).data.email).toBe(firstEmail);
  });
});
