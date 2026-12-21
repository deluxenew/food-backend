/**
 * E2E: глобальные настройки платформы (B-SA3).
 * Инфра: docker compose up -d postgres redis. Данные: миграция 006 + сид
 * (billing.currency=RUB, billing.plans=цены, feature_flags={}).
 *
 * T1 — GET /platform/settings: сид-ключи и форма строк, сортировка по key.
 * T2 — GET :key: 200 + строка; неизвестный ключ → 404; невалидный формат → 422.
 * T3 — PATCH :key: валидация по реестру (currency ISO-4217, plans строгий map,
 *      flags boolean); неизвестный ключ → 422; аудит setting.updated; восстановление.
 * T4 — цены из настройки: тенант с планом BUSINESS → amount по НАСТРОЙКЕ;
 *      смена плана на FREE → amount "0.00" (регресс: FREE отсеивался
 *      truthiness-проверкой цены); тенант удаляется в afterAll.
 * T5 — feature_flags: PATCH-создание флага; DELETE → GET 404; аудит setting.deleted.
 * T6 — DELETE: неизвестный ключ → 404; удаление currency → GET 404 →
 *      PATCH (upsert-создание) → аудит setting.created.
 * T7 — доступ: токен владельца точки → 403.
 */
import { eq, like, sql } from 'drizzle-orm';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';
import { platformSettings } from '../../src/database/schema/public/platform-settings';
import { subscriptions } from '../../src/database/schema/public/subscriptions';
import { tenants } from '../../src/database/schema/public/tenants';

const API = '/api/v1';
const PASSWORD = 'ChangeMe123!';
/** Сид-цены миграции 006 (копейки/месяц). */
const SEED_PLANS = { FREE: 0, BASIC: 99_000, BUSINESS: 249_000, PREMIUM: 499_000 };

let app: INestApplication;
let adminToken: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function auth(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

interface SettingRow {
  key: string;
  value: unknown;
  updatedAt: string;
}

describe('глобальные настройки платформы (B-SA3, e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();

    const login = await http().post(`${API}/auth/login`).send({ email: 'admin@platform.local', password: PASSWORD }).expect(201);
    adminToken = (login.body as { data: { accessToken: string } }).data.accessToken;
  });

  afterAll(async () => {
    // Очистка тенанта T4 + восстановление сид-настроек (best-effort).
    try {
      const stale = await db.select({ id: tenants.id }).from(tenants).where(like(tenants.slug, 'e2e-settings-%'));
      for (const t of stale) {
        await db.delete(subscriptions).where(eq(subscriptions.tenantId, t.id));
        await db.delete(tenants).where(eq(tenants.id, t.id));
      }
      await db
        .insert(platformSettings)
        .values([
          { key: 'billing.currency', value: 'RUB' },
          { key: 'billing.plans', value: SEED_PLANS },
          { key: 'feature_flags', value: {} },
        ])
        .onConflictDoUpdate({
          target: platformSettings.key,
          set: { value: sql`excluded.value`, updatedAt: new Date(), updatedBy: null },
        });
    } catch {
      // Best-effort: лишний тенант/настройка в dev-БД не ломает идемпотентный seed.
    }
    await app?.close();
  });

  it('T1: список настроек — сид-ключи, форма строк, сортировка по key', async () => {
    const res = await http().get(`${API}/platform/settings`).set(auth(adminToken)).expect(200);
    const rows = (res.body as { data: SettingRow[] }).data;
    const keys = rows.map((r) => r.key);
    expect(keys).toEqual([...keys].sort());
    expect(keys).toEqual(expect.arrayContaining(['billing.currency', 'billing.plans', 'feature_flags']));

    expect(rows.find((r) => r.key === 'billing.currency')!.value).toBe('RUB');
    expect(rows.find((r) => r.key === 'billing.plans')!.value).toEqual(SEED_PLANS);
    expect(rows.find((r) => r.key === 'feature_flags')!.value).toEqual({});
    for (const row of rows) {
      expect(Number.isNaN(Date.parse(row.updatedAt))).toBe(false);
    }
  });

  it('T2: GET :key — строка настройки, 404 и 422', async () => {
    const res = await http().get(`${API}/platform/settings/billing.currency`).set(auth(adminToken)).expect(200);
    expect((res.body as { data: SettingRow }).data).toMatchObject({ key: 'billing.currency', value: 'RUB' });

    await http().get(`${API}/platform/settings/no-such-key`).set(auth(adminToken)).expect(404);
    await http().get(`${API}/platform/settings/bad.key!`).set(auth(adminToken)).expect(422);
  });

  it('T3: PATCH :key — валидация по реестру, неизвестный ключ → 422, аудит', async () => {
    const usd = await http()
      .patch(`${API}/platform/settings/billing.currency`)
      .set(auth(adminToken))
      .send({ value: 'USD' })
      .expect(200);
    expect((usd.body as { data: SettingRow }).data.value).toBe('USD');

    // Реестр: валюта — три заглавные буквы ISO-4217.
    await http().patch(`${API}/platform/settings/billing.currency`).set(auth(adminToken)).send({ value: 'rub' }).expect(422);
    await http().patch(`${API}/platform/settings/billing.currency`).set(auth(adminToken)).send({ value: 'RUB1' }).expect(422);
    // Неизвестный ключ не принимается (новый тип настройки — через релиз backend).
    await http().patch(`${API}/platform/settings/unknown.flag`).set(auth(adminToken)).send({ value: true }).expect(422);
    // Цены: полный map, лишние ключи отклоняются (strict).
    await http()
      .patch(`${API}/platform/settings/billing.plans`)
      .set(auth(adminToken))
      .send({ value: { ...SEED_PLANS, ENTERPRISE: 1 } })
      .expect(422);
    await http().patch(`${API}/platform/settings/billing.plans`).set(auth(adminToken)).send({ value: { FREE: 0 } }).expect(422);
    // Флаги: только boolean.
    await http()
      .patch(`${API}/platform/settings/feature_flags`)
      .set(auth(adminToken))
      .send({ value: { flag: 'yes' } })
      .expect(422);

    // Восстановление значения + семантический аудит setting.updated.
    const restored = await http()
      .patch(`${API}/platform/settings/billing.currency`)
      .set(auth(adminToken))
      .send({ value: 'RUB' })
      .expect(200);
    expect((restored.body as { data: SettingRow }).data.value).toBe('RUB');

    const audit = await http().get(`${API}/platform/audit`).query({ limit: 200 }).set(auth(adminToken)).expect(200);
    const actions = (audit.body as { data: Array<{ action: string }> }).data.map((a) => a.action);
    expect(actions).toContain('setting.updated');
  });

  it('T4: цены тарифов читаются из настройки (ensureSubscription/changePlan)', async () => {
    // Цена BUSINESS по НАСТРОЙКЕ: 250000 копеек = "2500.00".
    await http()
      .patch(`${API}/platform/settings/billing.plans`)
      .set(auth(adminToken))
      .send({ value: { ...SEED_PLANS, BUSINESS: 250_000 } })
      .expect(200);

    const created = await http()
      .post(`${API}/platform/tenants`)
      .set(auth(adminToken))
      .send({ name: 'E2E Settings Prices', slug: 'e2e-settings-prices', plan: 'BUSINESS' })
      .expect(201);
    const tenantId = (created.body as { data: { tenant: { id: string } } }).data.tenant.id;

    const sub = await http().get(`${API}/platform/subscriptions`).set(auth(adminToken)).expect(200);
    const row = (sub.body as { data: Array<{ tenantSlug: string; amount: string }> }).data.find(
      (r) => r.tenantSlug === 'e2e-settings-prices',
    );
    expect(row, 'подписка нового тенанта').toBeDefined();
    expect(row!.amount).toBe('2500.00');

    // Смена плана на FREE: цена 0 — валидное значение (регресс truthiness-проверки).
    await http().patch(`${API}/platform/tenants/${tenantId}/plan`).set(auth(adminToken)).send({ plan: 'FREE' }).expect(200);
    const subAfter = await http().get(`${API}/platform/subscriptions`).set(auth(adminToken)).expect(200);
    const rowAfter = (subAfter.body as { data: Array<{ tenantSlug: string; amount: string }> }).data.find(
      (r) => r.tenantSlug === 'e2e-settings-prices',
    );
    expect(rowAfter!.amount).toBe('0.00');
  });

  it('T5: feature_flags — PATCH-создание флага, DELETE → 404, аудит', async () => {
    const patched = await http()
      .patch(`${API}/platform/settings/feature_flags`)
      .set(auth(adminToken))
      .send({ value: { platform_settings: true } })
      .expect(200);
    expect((patched.body as { data: SettingRow }).data.value).toEqual({ platform_settings: true });

    const deleted = await http().delete(`${API}/platform/settings/feature_flags`).set(auth(adminToken)).expect(200);
    expect(deleted.body).toEqual({ data: { key: 'feature_flags', deleted: true } });
    await http().get(`${API}/platform/settings/feature_flags`).set(auth(adminToken)).expect(404);

    const audit = await http().get(`${API}/platform/audit`).query({ limit: 200 }).set(auth(adminToken)).expect(200);
    const actions = (audit.body as { data: Array<{ action: string }> }).data.map((a) => a.action);
    expect(actions).toContain('setting.deleted');
  });

  it('T6: DELETE — 404 для неизвестного ключа; upsert-восстановление удалённой настройки', async () => {
    await http().delete(`${API}/platform/settings/no-such-key`).set(auth(adminToken)).expect(404);

    await http().delete(`${API}/platform/settings/billing.currency`).set(auth(adminToken)).expect(200);
    await http().get(`${API}/platform/settings/billing.currency`).set(auth(adminToken)).expect(404);

    // PATCH — upsert: восстановление удалённой настройки (аудит setting.created).
    const recreated = await http()
      .patch(`${API}/platform/settings/billing.currency`)
      .set(auth(adminToken))
      .send({ value: 'RUB' })
      .expect(200);
    expect((recreated.body as { data: SettingRow }).data.value).toBe('RUB');

    const audit = await http().get(`${API}/platform/audit`).query({ limit: 200 }).set(auth(adminToken)).expect(200);
    const actions = (audit.body as { data: Array<{ action: string }> }).data.map((a) => a.action);
    expect(actions).toContain('setting.created');
  });

  it('T7: доступ — у владельца точки платформенных роутов нет', async () => {
    const ownerLogin = await http().post(`${API}/auth/login`).send({ email: 'owner@demo.local', password: PASSWORD }).expect(201);
    const ownerToken = (ownerLogin.body as { data: { accessToken: string } }).data.accessToken;
    await http().get(`${API}/platform/settings`).set(auth(ownerToken)).expect(403);
    await http().patch(`${API}/platform/settings/billing.currency`).set(auth(ownerToken)).send({ value: 'USD' }).expect(403);
    await http().delete(`${API}/platform/settings/feature_flags`).set(auth(ownerToken)).expect(403);
  });
});