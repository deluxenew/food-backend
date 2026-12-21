/**
 * E2E: платформенный CRUD шаблонов уведомлений (B-SA4′).
 * Инфра: docker compose up -d postgres redis. Данные: таблица notification_templates
 * из 000_init.sql + сид (upsert по slug: order_created … queue_position_changed).
 *
 * T1 — GET /platform/notification-templates: сид-шаблоны, форма строк (ISO-даты,
 *      channels массивом), сортировка по slug.
 * T2 — GET :id: 200 + строка; неизвестный id → 404; невалидный uuid → 422.
 * T3 — POST: создание (isActive дефолт true); занятый slug → 409 {field:'slug'};
 *      невалидные title/channels → 422.
 * T4 — PATCH :id: частичное обновление (title/channels/isActive); смена slug на
 *      занятый → 409; updatedAt >= createdAt (триггера нет — сервис проставляет);
 *      неизвестный id → 404; пустое тело {} → 200 no-op.
 * T5 — DELETE: {id, deleted:true}; шаблон исчезает из списка; повтор → 404.
 * T6 — аудит: template.created/updated/deleted в /platform/audit.
 * T7 — доступ: токен владельца точки → 403 на всех роутах.
 */
import { like } from 'drizzle-orm';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';
import { notificationTemplates } from '../../src/database/schema/public/notification-templates';

const API = '/api/v1';
const PASSWORD = 'ChangeMe123!';
/** Сид-шаблоны (seed.ts) — проверяем присутствие в списке. */
const SEED_SLUGS = ['order_created', 'order_confirmed', 'order_ready', 'payment_paid', 'queue_position_changed'];

let app: INestApplication;
let adminToken: string;
/** id созданного в T3 шаблона (T4/T5 продолжают с ним). */
let templateId: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function auth(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

interface TemplateRow {
  id: string;
  slug: string;
  titleTemplate: string;
  bodyTemplate: string;
  channels: string[];
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

const CREATE_BODY = {
  slug: 'e2e_tpl_created',
  titleTemplate: 'E2E-шаблон {{orderNumber}}',
  bodyTemplate: 'Тестовый текст заказа №{{orderNumber}}',
  channels: ['PUSH', 'EMAIL'],
};

describe('шаблоны уведомлений платформы (B-SA4′, e2e)', () => {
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
    // Очистка e2e-шаблонов (best-effort: лишний шаблон в dev-БД не ломает сид).
    try {
      await db.delete(notificationTemplates).where(like(notificationTemplates.slug, 'e2e\\_%'));
      await db.delete(notificationTemplates).where(like(notificationTemplates.slug, 'e2e-%'));
    } catch {
      // Best-effort.
    }
    await app?.close();
  });

  it('T1: список шаблонов — сид-шаблоны, форма строк, сортировка по slug', async () => {
    const res = await http().get(`${API}/platform/notification-templates`).set(auth(adminToken)).expect(200);
    const rows = (res.body as { data: TemplateRow[] }).data;
    const slugs = rows.map((r) => r.slug);
    expect(slugs).toEqual([...slugs].sort());
    expect(slugs).toEqual(expect.arrayContaining(SEED_SLUGS));

    const created = rows.find((r) => r.slug === 'order_created')!;
    expect(Array.isArray(created.channels)).toBe(true);
    expect(created.channels).toContain('PUSH');
    expect(typeof created.isActive).toBe('boolean');
    expect(created.titleTemplate).toContain('{{orderNumber}}');
    for (const row of rows) {
      expect(Number.isNaN(Date.parse(row.createdAt))).toBe(false);
      expect(Number.isNaN(Date.parse(row.updatedAt))).toBe(false);
    }
  });

  it('T2: GET :id — строка шаблона, 404 и 422', async () => {
    const list = await http().get(`${API}/platform/notification-templates`).set(auth(adminToken)).expect(200);
    const rows = (list.body as { data: TemplateRow[] }).data;
    const existing = rows.find((r) => r.slug === 'order_created')!;

    const res = await http().get(`${API}/platform/notification-templates/${existing.id}`).set(auth(adminToken)).expect(200);
    expect((res.body as { data: TemplateRow }).data).toMatchObject({ id: existing.id, slug: 'order_created' });

    await http().get(`${API}/platform/notification-templates/11111111-1111-4111-8111-111111111111`).set(auth(adminToken)).expect(404);
    await http().get(`${API}/platform/notification-templates/not-uuid`).set(auth(adminToken)).expect(422);
  });

  it('T3: POST — создание, isActive дефолт true; занятый slug → 409; невалид → 422', async () => {
    const created = await http().post(`${API}/platform/notification-templates`).set(auth(adminToken)).send(CREATE_BODY).expect(201);
    const row = (created.body as { data: TemplateRow }).data;
    templateId = row.id;
    expect(row).toMatchObject({ slug: CREATE_BODY.slug, isActive: true, channels: ['PUSH', 'EMAIL'] });

    // Занятый slug: pre-check → 409 с details.field.
    const conflict = await http().post(`${API}/platform/notification-templates`).set(auth(adminToken)).send(CREATE_BODY).expect(409);
    expect((conflict.body as { error: { code: string; details: { field: string } } }).error.details.field).toBe('slug');

    // Валидация: пустые каналы, дубли каналов, верхний регистр в slug, пустой body.
    await http()
      .post(`${API}/platform/notification-templates`)
      .set(auth(adminToken))
      .send({ ...CREATE_BODY, slug: 'e2e_tpl_bad1', channels: [] })
      .expect(422);
    await http()
      .post(`${API}/platform/notification-templates`)
      .set(auth(adminToken))
      .send({ ...CREATE_BODY, slug: 'e2e_tpl_bad2', channels: ['PUSH', 'PUSH'] })
      .expect(422);
    await http()
      .post(`${API}/platform/notification-templates`)
      .set(auth(adminToken))
      .send({ ...CREATE_BODY, slug: 'BAD_Slug' })
      .expect(422);
    await http()
      .post(`${API}/platform/notification-templates`)
      .set(auth(adminToken))
      .send({ ...CREATE_BODY, slug: 'e2e_tpl_bad3', titleTemplate: '', bodyTemplate: '' })
      .expect(422);
  });

  it('T4: PATCH :id — частичное обновление, смена slug, 409/404, no-op', async () => {
    const before = await http().get(`${API}/platform/notification-templates/${templateId}`).set(auth(adminToken)).expect(200);
    const beforeRow = (before.body as { data: TemplateRow }).data;

    const patched = await http()
      .patch(`${API}/platform/notification-templates/${templateId}`)
      .set(auth(adminToken))
      .send({ titleTemplate: 'E2E-шаблон v2', channels: ['PUSH'], isActive: false })
      .expect(200);
    const row = (patched.body as { data: TemplateRow }).data;
    expect(row).toMatchObject({ slug: beforeRow.slug, titleTemplate: 'E2E-шаблон v2', channels: ['PUSH'], isActive: false });
    expect(Date.parse(row.updatedAt)).toBeGreaterThanOrEqual(Date.parse(row.createdAt));

    // Смена slug на занятый другим шаблоном → 409.
    await http()
      .patch(`${API}/platform/notification-templates/${templateId}`)
      .set(auth(adminToken))
      .send({ slug: 'order_created' })
      .expect(409);

    // Свободный slug — разрешён; возвращаем исходный (чистота последующих шагов).
    const renamed = await http()
      .patch(`${API}/platform/notification-templates/${templateId}`)
      .set(auth(adminToken))
      .send({ slug: 'e2e_tpl_renamed', isActive: true })
      .expect(200);
    expect((renamed.body as { data: TemplateRow }).data.slug).toBe('e2e_tpl_renamed');
    await http()
      .patch(`${API}/platform/notification-templates/${templateId}`)
      .set(auth(adminToken))
      .send({ slug: beforeRow.slug })
      .expect(200);

    // Пустое тело — частичная схема: no-op (паритет campaignUpdateSchema).
    const noop = await http().patch(`${API}/platform/notification-templates/${templateId}`).set(auth(adminToken)).send({}).expect(200);
    expect((noop.body as { data: TemplateRow }).data.slug).toBe(beforeRow.slug);

    // Неизвестный id → 404; невалидный uuid → 422.
    await http().patch(`${API}/platform/notification-templates/11111111-1111-4111-8111-111111111111`).set(auth(adminToken)).send({ isActive: true }).expect(404);
    await http().patch(`${API}/platform/notification-templates/not-uuid`).set(auth(adminToken)).send({ isActive: true }).expect(422);
  });

  it('T5: DELETE — {id, deleted:true}, шаблон исчезает, повтор → 404', async () => {
    const deleted = await http().delete(`${API}/platform/notification-templates/${templateId}`).set(auth(adminToken)).expect(200);
    expect(deleted.body).toEqual({ data: { id: templateId, deleted: true } });

    const list = await http().get(`${API}/platform/notification-templates`).set(auth(adminToken)).expect(200);
    const slugs = (list.body as { data: TemplateRow[] }).data.map((r) => r.slug);
    expect(slugs).not.toContain(CREATE_BODY.slug);
    expect(slugs).not.toContain('e2e_tpl_renamed');

    await http().delete(`${API}/platform/notification-templates/${templateId}`).set(auth(adminToken)).expect(404);
    await http().delete(`${API}/platform/notification-templates/not-uuid`).set(auth(adminToken)).expect(422);
  });

  it('T6: аудит — template.created/updated/deleted', async () => {
    const audit = await http().get(`${API}/platform/audit`).query({ limit: 200 }).set(auth(adminToken)).expect(200);
    const actions = (audit.body as { data: Array<{ action: string; entityType: string }> }).data;
    expect(actions.map((a) => a.action)).toContain('template.created');
    expect(actions.map((a) => a.action)).toContain('template.updated');
    expect(actions.map((a) => a.action)).toContain('template.deleted');
    expect(actions.some((a) => a.action === 'template.created' && a.entityType === 'template')).toBe(true);
  });

  it('T7: доступ — у владельца точки платформенных роутов нет', async () => {
    const ownerLogin = await http().post(`${API}/auth/login`).send({ email: 'owner@demo.local', password: PASSWORD }).expect(201);
    const ownerToken = (ownerLogin.body as { data: { accessToken: string } }).data.accessToken;
    await http().get(`${API}/platform/notification-templates`).set(auth(ownerToken)).expect(403);
    await http().post(`${API}/platform/notification-templates`).set(auth(ownerToken)).send(CREATE_BODY).expect(403);
    await http().patch(`${API}/platform/notification-templates/${templateId}`).set(auth(ownerToken)).send({ isActive: true }).expect(403);
    await http().delete(`${API}/platform/notification-templates/${templateId}`).set(auth(ownerToken)).expect(403);
  });
});