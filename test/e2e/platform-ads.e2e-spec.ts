/**
 * E2E: удаление кампаний/креативов и CTR-статистика платформы (B-SA4).
 * Инфра: docker compose up -d postgres redis. Данные: сид (кампания
 * «My Home 3D») + созданные в тесте кампании (очистка в afterAll).
 *
 * T1 — GET /platform/ads/stats: форма строк {campaignId, impressions, clicks, ctr}.
 * T2 — создание кампании + креатива: кампания в списке и в статистике (0/0/0).
 * T3 — показы/клики (живой GROUP BY): 4 показа + 1 клик → ctr 25.
 * T4 — DELETE креатива: кампания остаётся, показы/клики креатива сносятся каскадом.
 * T5 — DELETE кампании: кампания исчезает из списка/статистики; креативы и
 *      показы/клики сносятся каскадом.
 * T6 — ошибки: неизвестная кампания/креатив → 404; невалидный uuid → 422.
 * T7 — аудит: campaign.deleted / creative.deleted.
 * T8 — доступ: токен владельца точки → 403.
 * T9 — S7: javascript:/data: ctaUrl/imageUrl → 422; https проходит.
 */
import { eq, like } from 'drizzle-orm';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';
import { adCampaigns } from '../../src/database/schema/public/ad-campaigns';
import { adCreatives } from '../../src/database/schema/public/ad-creatives';
import { adImpressions } from '../../src/database/schema/public/ad-impressions';
import { adClicks } from '../../src/database/schema/public/ad-clicks';
import { tenants } from '../../src/database/schema/public/tenants';

const API = '/api/v1';
const PASSWORD = 'ChangeMe123!';

let app: INestApplication;
let adminToken: string;
let demoTenantId: string;
/** Кампания/креатив тестов T2–T5 (создаются в T2, удаляются в T4/T5). */
let statsCampaignId: string;
let statsCreativeId: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function auth(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

interface StatsRow {
  campaignId: string;
  impressions: number;
  clicks: number;
  ctr: number;
}

async function statsRow(campaignId: string): Promise<StatsRow | undefined> {
  const res = await http().get(`${API}/platform/ads/stats`).set(auth(adminToken)).expect(200);
  const rows = (res.body as { data: StatsRow[] }).data;
  return rows.find((row) => row.campaignId === campaignId);
}

describe('реклама платформы: удаление и статистика (B-SA4, e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();

    const login = await http().post(`${API}/auth/login`).send({ email: 'admin@platform.local', password: PASSWORD }).expect(201);
    adminToken = (login.body as { data: { accessToken: string } }).data.accessToken;

    const [demo] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, 'demo-shaurma')).limit(1);
    demoTenantId = demo!.id;
  });

  afterAll(async () => {
    // Очистка тестовых кампаний (каскад снёс креативы/показы/клики).
    try {
      const stale = await db.select({ id: adCampaigns.id }).from(adCampaigns).where(like(adCampaigns.name, 'E2E Ads %'));
      for (const campaign of stale) {
        await db.delete(adCampaigns).where(eq(adCampaigns.id, campaign.id));
      }
    } catch {
      // Best-effort: лишняя кампания в dev-БД не ломает сид.
    }
    await app?.close();
  });

  it('T1: статистика — форма строк {campaignId, impressions, clicks, ctr}', async () => {
    const res = await http().get(`${API}/platform/ads/stats`).set(auth(adminToken)).expect(200);
    const rows = (res.body as { data: StatsRow[] }).data;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(typeof row.campaignId).toBe('string');
      expect(Number.isInteger(row.impressions)).toBe(true);
      expect(Number.isInteger(row.clicks)).toBe(true);
      expect(typeof row.ctr).toBe('number');
      expect(row.impressions).toBeGreaterThanOrEqual(0);
      expect(row.clicks).toBeGreaterThanOrEqual(0);
    }
  });

  it('T2: создание кампании и креатива — кампания в статистике с нулями', async () => {
    const created = await http()
      .post(`${API}/platform/ads`)
      .set(auth(adminToken))
      .send({ name: 'E2E Ads Stats', type: 'BANNER', placement: 'CART' })
      .expect(201);
    const campaignId = (created.body as { data: { id: string } }).data.id;

    const creative = await http()
      .post(`${API}/platform/ads/${campaignId}/creatives`)
      .set(auth(adminToken))
      .send({ title: 'E2E Ads creative' })
      .expect(201);
    const creativeId = (creative.body as { data: { id: string } }).data.id;

    const list = await http().get(`${API}/platform/ads`).set(auth(adminToken)).expect(200);
    expect((list.body as { data: Array<{ id: string }> }).data.map((c) => c.id)).toContain(campaignId);

    const row = await statsRow(campaignId);
    expect(row).toMatchObject({ impressions: 0, clicks: 0, ctr: 0 });

    // Сохраним идентификаторы для T3/T4/T5.
    statsCampaignId = campaignId;
    statsCreativeId = creativeId;
  });

  it('T3: показы и клики — живой агрегат (4 показа + 1 клик → ctr 25)', async () => {
    await db.insert(adImpressions).values([
      { creativeId: statsCreativeId, campaignId: statsCampaignId, tenantId: demoTenantId, sessionId: 'e2e-ads-1' },
      { creativeId: statsCreativeId, campaignId: statsCampaignId, tenantId: demoTenantId, sessionId: 'e2e-ads-2' },
      { creativeId: statsCreativeId, campaignId: statsCampaignId, tenantId: demoTenantId, sessionId: 'e2e-ads-3' },
      { creativeId: statsCreativeId, campaignId: statsCampaignId, tenantId: demoTenantId, sessionId: 'e2e-ads-4' },
    ]);
    await db.insert(adClicks).values({ creativeId: statsCreativeId, campaignId: statsCampaignId, tenantId: demoTenantId, sessionId: 'e2e-ads-1' });

    const row = await statsRow(statsCampaignId);
    expect(row).toMatchObject({ impressions: 4, clicks: 1, ctr: 25 });
  });

  it('T4: DELETE креатива — кампания остаётся, показы/клики каскадом', async () => {
    const deleted = await http()
      .delete(`${API}/platform/ads/${statsCampaignId}/creatives/${statsCreativeId}`)
      .set(auth(adminToken))
      .expect(200);
    expect(deleted.body).toEqual({ data: { id: statsCreativeId, deleted: true } });

    // Креатив и его события сносятся; кампания и её строка статистики остаются.
    const creatives = await db.select({ id: adCreatives.id }).from(adCreatives).where(eq(adCreatives.campaignId, statsCampaignId));
    expect(creatives).toHaveLength(0);
    const impressions = await db.select({ id: adImpressions.id }).from(adImpressions).where(eq(adImpressions.campaignId, statsCampaignId));
    expect(impressions).toHaveLength(0);

    const row = await statsRow(statsCampaignId);
    expect(row).toMatchObject({ impressions: 0, clicks: 0, ctr: 0 });
  });

  it('T5: DELETE кампании — исчезает из списка и статистики, каскад полный', async () => {
    const deleted = await http().delete(`${API}/platform/ads/${statsCampaignId}`).set(auth(adminToken)).expect(200);
    expect(deleted.body).toEqual({ data: { id: statsCampaignId, deleted: true } });

    const list = await http().get(`${API}/platform/ads`).set(auth(adminToken)).expect(200);
    expect((list.body as { data: Array<{ id: string }> }).data.map((c) => c.id)).not.toContain(statsCampaignId);

    const clicks = await db.select({ id: adClicks.id }).from(adClicks).where(eq(adClicks.campaignId, statsCampaignId));
    expect(clicks).toHaveLength(0);

    const row = await statsRow(statsCampaignId);
    expect(row).toBeUndefined();
  });

  it('T6: ошибки — неизвестная кампания/креатив → 404; невалидный uuid → 422', async () => {
    await http().delete(`${API}/platform/ads/${randomUUID()}`).set(auth(adminToken)).expect(404);
    await http().delete(`${API}/platform/ads/${randomUUID()}/creatives/${randomUUID()}`).set(auth(adminToken)).expect(404);
    await http().delete(`${API}/platform/ads/not-a-uuid`).set(auth(adminToken)).expect(422);
    await http().delete(`${API}/platform/ads/${randomUUID()}/creatives/no-uuid`).set(auth(adminToken)).expect(422);
  });

  it('T7: аудит — campaign.deleted и creative.deleted', async () => {
    const audit = await http().get(`${API}/platform/audit`).query({ limit: 200 }).set(auth(adminToken)).expect(200);
    const actions = (audit.body as { data: Array<{ action: string }> }).data.map((a) => a.action);
    expect(actions).toContain('creative.deleted');
    expect(actions).toContain('campaign.deleted');
  });

  it('T8: доступ — у владельца точки платформенных роутов нет', async () => {
    const ownerLogin = await http().post(`${API}/auth/login`).send({ email: 'owner@demo.local', password: PASSWORD }).expect(201);
    const ownerToken = (ownerLogin.body as { data: { accessToken: string } }).data.accessToken;
    await http().get(`${API}/platform/ads/stats`).set(auth(ownerToken)).expect(403);
    await http().delete(`${API}/platform/ads/${randomUUID()}`).set(auth(ownerToken)).expect(403);
    await http().delete(`${API}/platform/ads/${randomUUID()}/creatives/${randomUUID()}`).set(auth(ownerToken)).expect(403);
  });

  it('T9: S7 — javascript:/data: ctaUrl и imageUrl → 422; https проходит', async () => {
    const created = await http()
      .post(`${API}/platform/ads`)
      .set(auth(adminToken))
      .send({ name: 'E2E Ads XSS', type: 'BANNER', placement: 'CART' })
      .expect(201);
    const campaignId = (created.body as { data: { id: string } }).data.id;

    // Stored XSS-векторы отклоняются на валидации DTO.
    await http()
      .post(`${API}/platform/ads/${campaignId}/creatives`)
      .set(auth(adminToken))
      .send({ title: 'XSS', ctaUrl: 'javascript:alert(1)' })
      .expect(422);
    await http()
      .post(`${API}/platform/ads/${campaignId}/creatives`)
      .set(auth(adminToken))
      .send({ title: 'XSS', imageUrl: 'data:text/html,<script>alert(1)</script>' })
      .expect(422);

    // Легитимный URL проходит (refine не слишком строгий).
    await http()
      .post(`${API}/platform/ads/${campaignId}/creatives`)
      .set(auth(adminToken))
      .send({ title: 'OK', ctaUrl: 'https://example.com/promo' })
      .expect(201);

    // Каскадная очистка кампании (afterAll тоже покрыт pattern 'E2E Ads %').
    await http().delete(`${API}/platform/ads/${campaignId}`).set(auth(adminToken)).expect(200);
  });
});