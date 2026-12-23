/**
 * E2E: /tenant/files — менеджер файлов тенанта (фаза 2).
 * Требует инфраструктуры: docker compose up -d postgres redis.
 * Данные: seed (demo-shaurma + costroma-grill, ChangeMe123!).
 *
 * Проверяем:
 *  T1 — upload png (owner, ?category=menu) → 201: запись реестра, ключ
 *       tenant-<tenantId>/menu/<uuid>.png, файл на диске UPLOAD_DIR;
 *  T2 — list: файл виден, фильтр ?category=…, невалидная категория → 422;
 *  T3 — usage: usedBytes/fileCount;
 *  T4 — get по id → 201-запись;
 *  T5 — delete → 200, файл исчезает из list/get (404), на диске остаётся
 *       (soft-delete; физическое удаление — cleanup-воркер, фаза 3);
 *  T6 — без файла → 422 VALIDATION_ERROR; gif → 415 FILE_TYPE_INVALID;
 *  T7 — RBAC: STAFF → 403; без токена → 401;
 *  T8 — кросс-тенант: чужой файл (costroma-grill) не виден → 404/не в list.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { resetConfiguration } from '../../src/config/configuration';
import { pool } from '../../src/database/connection';

const API = '/api/v1';
const PASSWORD = 'ChangeMe123!';

/** 1×1 пиксель PNG (валидный заголовок, magic bytes проходят). */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

interface FileRecordBody {
  data: { id: string; category: string; url: string; contentType: string; sizeBytes: number };
}
interface ListBody {
  data: Array<{ id: string; category: string }>;
}
interface UsageBody {
  data: { usedBytes: number; fileCount: number };
}
interface ErrorBody {
  error: { code: string };
}

let app: INestApplication;
let uploadDir: string;
let runStartedAt: Date;

function http(): request.Agent {
  return request(app.getHttpServer());
}

async function login(email: string, slug: string): Promise<string> {
  const res = await http()
    .post(`${API}/auth/login`)
    .set('X-Tenant-Slug', slug)
    .send({ email, password: PASSWORD })
    .expect(201);
  return (res.body as { data: { accessToken: string } }).data.accessToken;
}

describe('/tenant/files — менеджер файлов (e2e)', () => {
  let ownerToken: string;
  let costromaToken: string;
  let fileId: string;
  let fileKey: string;

  beforeAll(async () => {
    // uploads e2e — во временный каталог, не в ./uploads репозитория.
    uploadDir = await mkdtemp(path.join(tmpdir(), 'files-e2e-'));
    process.env.UPLOAD_DIR = uploadDir;
    resetConfiguration();
    // Время отсчёта — по часам БД: записи files, созданные за этот прогон,
    // жёстко удаляются в afterAll (иначе накапливаются в dev-БД между прогонами).
    runStartedAt = (await pool.query('SELECT now() AS started_at')).rows[0]!.started_at;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    // Зеркало статики main.ts: /uploads ВНЕ /api-префикса.
    app.use('/uploads', express.static(path.resolve(uploadDir), { fallthrough: true }));
    await app.init();
  });

  afterAll(async () => {
    // Жёсткое удаление записей files, созданных за этот прогон: e2e-артефакты не
    // должны накапливаться в dev-БД (seed записей files не создаёт; окно по часам
    // БД ловит записи и при падении теста на середине цепочки).
    try {
      await pool.query('DELETE FROM tenant_demo_shaurma.files WHERE created_at >= $1', [runStartedAt]);
    } catch {
      // Best-effort.
    }
    await app?.close();
    await rm(uploadDir, { recursive: true, force: true }).catch(() => {});
  });

  // Throttle-счётчики живут в Redis между прогонами — чистим перед каждым тестом.
  beforeEach(async () => {
    const { redis } = await import('../../src/database/redis');
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'throttle:*', 'COUNT', 200);
      cursor = next;
      if (keys.length) await redis.del(keys);
    } while (cursor !== '0');
  });

  it('T1: upload png → 201; ключ tenant-<tid>/menu/<uuid>.png; файл на диске', async () => {
    ownerToken = await login('owner@demo.local', 'demo-shaurma');

    const res = await http()
      .post(`${API}/tenant/files/upload?category=menu`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', TINY_PNG, 'photo.png')
      .expect(201);

    const record = (res.body as FileRecordBody).data;
    fileId = record.id;
    expect(record.category).toBe('menu');
    expect(record.contentType).toBe('image/png');
    expect(record.sizeBytes).toBe(TINY_PNG.length);
    expect(record.url).toContain('/uploads/tenant-');

    // Ключ = путь после /uploads/; файл реально записан в UPLOAD_DIR/<key>.
    fileKey = record.url.split('/uploads/')[1]!;
    expect(fileKey).toMatch(/^tenant-[0-9a-f-]{36}\/menu\/[0-9a-f-]{36}\.png$/);
    const onDisk = await readFile(path.join(uploadDir, fileKey));
    expect(onDisk.equals(TINY_PNG)).toBe(true);
  });

  it('T2: list видит файл; фильтр категории; невалидная категория → 422', async () => {
    const all = await http()
      .get(`${API}/tenant/files`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect((all.body as ListBody).data.some((f) => f.id === fileId)).toBe(true);

    const menuOnly = await http()
      .get(`${API}/tenant/files?category=menu`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect((menuOnly.body as ListBody).data.some((f) => f.id === fileId)).toBe(true);

    const avatarOnly = await http()
      .get(`${API}/tenant/files?category=avatar`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect((avatarOnly.body as ListBody).data.some((f) => f.id === fileId)).toBe(false);

    const bad = await http()
      .get(`${API}/tenant/files?category=bogus`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(422);
    expect((bad.body as ErrorBody).error.code).toBe('VALIDATION_ERROR');
  });

  it('T3: usage учитывает размер и число живых файлов', async () => {
    const res = await http()
      .get(`${API}/tenant/files/usage`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    const usage = (res.body as UsageBody).data;
    expect(usage.usedBytes).toBeGreaterThanOrEqual(TINY_PNG.length);
    expect(usage.fileCount).toBeGreaterThanOrEqual(1);
  });

  it('T4: get по id → та же запись', async () => {
    const res = await http()
      .get(`${API}/tenant/files/${fileId}`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect((res.body as FileRecordBody).data.id).toBe(fileId);
  });

  it('T5: delete → 200; из list/get исчезает (404); на диске остаётся (soft-delete)', async () => {
    await http()
      .delete(`${API}/tenant/files/${fileId}`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);

    await http()
      .get(`${API}/tenant/files/${fileId}`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(404);

    const list = await http()
      .get(`${API}/tenant/files`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect((list.body as ListBody).data.some((f) => f.id === fileId)).toBe(false);

    // Soft-delete: физический файл ещё на диске (удалит cleanup-воркер, фаза 3).
    await expect(readFile(path.join(uploadDir, fileKey))).resolves.toBeTruthy();
  });

  it('T6: без файла → 422 VALIDATION_ERROR; gif → 415 FILE_TYPE_INVALID', async () => {
    await http()
      .post(`${API}/tenant/files/upload?category=logo`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({})
      .expect(422);

    const gif = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(16, 0)]);
    const res = await http()
      .post(`${API}/tenant/files/upload?category=logo`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', gif, { filename: 'logo.gif', contentType: 'image/gif' });
    expect(res.status).toBe(415);
    expect((res.body as ErrorBody).error.code).toBe('FILE_TYPE_INVALID');

    // Без query-категории → 422 (зод-валидация query).
    const noCategory = await http()
      .post(`${API}/tenant/files/upload`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', TINY_PNG, 'photo.png');
    expect(noCategory.status).toBe(422);
  });

  it('T7: RBAC — STAFF → 403; без токена → 401', async () => {
    const staffToken = await login('staff@demo.local', 'demo-shaurma');
    const forbidden = await http()
      .get(`${API}/tenant/files`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Authorization', `Bearer ${staffToken}`)
      .expect(403);
    expect((forbidden.body as ErrorBody).error.code).toBe('FORBIDDEN');

    // Резолв тенанта (middleware) идёт до JwtGuard: без X-Tenant-Slug — 404;
    // 401 проверяем со валидным слагом и без токена.
    const noTenant = await http().get(`${API}/tenant/files`).expect(404);
    expect((noTenant.body as ErrorBody).error.code).toBe('TENANT_NOT_FOUND');

    const unauthenticated = await http()
      .get(`${API}/tenant/files`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .expect(401);
    expect((unauthenticated.body as ErrorBody).error.code).toBe('UNAUTHORIZED');
  });

  it('T8: кросс-тенант — чужой файл не виден (404, нет в list)', async () => {
    // Новый файл в demo (T5 удалил старый) для проверки изоляции.
    const uploaded = await http()
      .post(`${API}/tenant/files/upload?category=banner`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', TINY_PNG, 'banner.png')
      .expect(201);
    const foreignId = (uploaded.body as FileRecordBody).data.id;
    costromaToken = await login('owner@costroma.local', 'costroma-grill');

    await http()
      .get(`${API}/tenant/files/${foreignId}`)
      .set('X-Tenant-Slug', 'costroma-grill')
      .set('Authorization', `Bearer ${costromaToken}`)
      .expect(404);

    const list = await http()
      .get(`${API}/tenant/files`)
      .set('X-Tenant-Slug', 'costroma-grill')
      .set('Authorization', `Bearer ${costromaToken}`)
      .expect(200);
    expect((list.body as ListBody).data.some((f) => f.id === foreignId)).toBe(false);

    // Удалить за собой, чтобы не засорять demo-схему между прогонами.
    await http()
      .delete(`${API}/tenant/files/${foreignId}`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
  });
});