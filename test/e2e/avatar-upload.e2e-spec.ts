/**
 * E2E: POST /auth/avatar — загрузка аватара (O1).
 * Требует инфраструктуры: docker compose up -d postgres redis.
 * Токен — CUSTOMER (customer-register); эндпоинт для любой роли.
 *
 * Проверяем:
 *  T1 — png → 201 { user.avatarUrl = /uploads/avatars/<userId>.png }, файл на
 *       диске, GET /auth/me отдаёт avatarUrl;
 *  T2 — перезагрузка jpeg → .jpg, файл СТАРОГО расширения удалён;
 *  T3 — без файла → 422 VALIDATION_ERROR;
 *  T4 — gif (вне whitelist) → 415 FILE_TYPE_INVALID;
 *  T5 — >5 МБ → 413 FILE_TOO_LARGE (multer LIMIT_FILE_SIZE);
 *  T6 — статика ВНЕ /api: GET /uploads/avatars/<file> → 200 image/jpeg + CORP;
 *  T7 — без токена → 401.
 * Замечание: на эндпоинте throttle 10/мин — запросов к /auth/avatar в файле 7.
 */
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { randomInt, randomUUID } from 'node:crypto';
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
const SLUG = 'demo-shaurma';

/** 1×1 пиксель PNG (валидный заголовок; как в admin-menu e2e). */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
/** JPEG: валидные magic bytes (FF D8 FF) + хвост — файл крошечный. */
const TINY_JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00]), Buffer.alloc(16, 7)]);

interface UserBody {
  data: {
    accessToken?: string;
    user: { id: string; name: string; avatarUrl: string | null; role: string; hasPassword: boolean };
  };
}

interface ErrorBody {
  error: { code: string };
}

let app: INestApplication;
let uploadDir: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function randomPhone(): string {
  let digits = '';
  for (let i = 0; i < 10; i++) digits += String(randomInt(0, 10));
  return `+7${digits}`;
}

/** Регистрация клиента паролем + access-токен. */
async function registerCustomer(prefix: string): Promise<{ token: string; userId: string }> {
  const email = `${prefix}-${randomUUID().replace(/-/g, '')}@example.com`;
  const res = await http()
    .post(`${API}/auth/customer-register?tenant=${SLUG}`)
    .send({ name: `${prefix} Клиент`, email, phone: randomPhone(), password: PASSWORD })
    .expect(201);
  const user = (res.body as UserBody).data.user;
  return { token: (res.body as UserBody).data.accessToken!, userId: user.id };
}

describe('POST /auth/avatar — загрузка аватара (O1, e2e)', () => {
  beforeAll(async () => {
    // Throttle-счётчики RedisThrottlerStorage живут в Redis между прогонами —
    // чистим (образец profile-update e2e; лимит 10/мин на эндпоинте).
    const { redis } = await import('../../src/database/redis');
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'throttle:*', 'COUNT', 200);
      cursor = next;
      if (keys.length) await redis.del(keys);
    } while (cursor !== '0');

    // uploads e2e — во временный каталог, не в ./uploads репозитория.
    uploadDir = await mkdtemp(path.join(tmpdir(), 'avatar-uploads-e2e-'));
    process.env.UPLOAD_DIR = uploadDir;
    resetConfiguration();

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    // Зеркало статики main.ts: /uploads ВНЕ /api-префикса, CORP cross-origin.
    app.use(
      '/uploads',
      express.static(path.resolve(uploadDir), {
        fallthrough: true,
        setHeaders: (res) => {
          res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        },
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    // Очистка зарегистрированных клиентов (avatar-t*): public.users + customers
    // тенанта — иначе CUSTOMER-ы накапливаются в dev-БД между прогонами. У
    // customers нет FK на users; refresh-tokens пользователей каскадны.
    try {
      await pool.query("DELETE FROM public.users WHERE email LIKE 'avatar-t%@example.com'");
      await pool.query(`DELETE FROM tenant_${SLUG.replace(/-/g, '_')}.customers WHERE email LIKE 'avatar-t%@example.com'`);
    } catch {
      // Best-effort.
    }
    await app?.close();
    await rm(uploadDir, { recursive: true, force: true }).catch(() => {});
  });

  // S12: на customer-register строгий лимит 5/мин на IP — регистрации здесь
  // ФИКСТУРЫ (по 1 на тест). Чистим throttle:* перед каждым тестом (образец setupFiles).
  beforeEach(async () => {
    const { redis } = await import('../../src/database/redis');
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'throttle:*', 'COUNT', 200);
      cursor = next;
      if (keys.length) await redis.del(keys);
    } while (cursor !== '0');
  });

  it('T1: png → 201 avatarUrl /uploads/avatars/<userId>.png; файл на диске; /auth/me отдаёт URL', async () => {
    const { token, userId } = await registerCustomer('avatar-t1');

    const res = await http()
      .post(`${API}/auth/avatar`)
      .set('Authorization', `Bearer ${token}`)
      .attach('file', TINY_PNG, 'avatar.png')
      .expect(201);

    const user = (res.body as UserBody).data.user;
    expect(user.avatarUrl).toContain(`/uploads/avatars/${userId}.png`);

    // Файл реально записан в UPLOAD_DIR/avatars/<userId>.png.
    const onDisk = await readFile(path.join(uploadDir, 'avatars', `${userId}.png`));
    expect(onDisk.equals(TINY_PNG)).toBe(true);

    // GET /auth/me — тот же URL в UserResponse.avatarUrl.
    const me = await http().get(`${API}/auth/me`).set('Authorization', `Bearer ${token}`).expect(200);
    expect((me.body as UserBody).data.user.avatarUrl).toBe(user.avatarUrl);
  });

  it('T2: перезагрузка jpeg → .jpg; файл старого расширения (.png) удалён', async () => {
    const { token, userId } = await registerCustomer('avatar-t2');

    await http()
      .post(`${API}/auth/avatar`)
      .set('Authorization', `Bearer ${token}`)
      .attach('file', TINY_PNG, 'avatar.png')
      .expect(201);

    const res = await http()
      .post(`${API}/auth/avatar`)
      .set('Authorization', `Bearer ${token}`)
      .attach('file', TINY_JPEG, { filename: 'avatar.jpg', contentType: 'image/jpeg' })
      .expect(201);

    const user = (res.body as UserBody).data.user;
    expect(user.avatarUrl).toContain(`/uploads/avatars/${userId}.jpg`);

    // Старый .png удалён best-effort — слот чистый.
    const { readdir } = await import('node:fs/promises');
    const files = await readdir(path.join(uploadDir, 'avatars'));
    expect(files).toContain(`${userId}.jpg`);
    expect(files).not.toContain(`${userId}.png`);
  });

  it('T3: без файла → 422 VALIDATION_ERROR', async () => {
    const { token } = await registerCustomer('avatar-t3');

    const res = await http()
      .post(`${API}/auth/avatar`)
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(422);
    expect((res.body as ErrorBody).error.code).toBe('VALIDATION_ERROR');
  });

  it('T4: gif (вне whitelist) → 415 FILE_TYPE_INVALID', async () => {
    const { token } = await registerCustomer('avatar-t4');
    const gif = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(16, 0)]);

    const res = await http()
      .post(`${API}/auth/avatar`)
      .set('Authorization', `Bearer ${token}`)
      .attach('file', gif, { filename: 'avatar.gif', contentType: 'image/gif' });
    expect(res.status).toBe(415);
    expect((res.body as ErrorBody).error.code).toBe('FILE_TYPE_INVALID');
  });

  it('T5: >5 МБ → 413 FILE_TOO_LARGE (multer LIMIT_FILE_SIZE)', async () => {
    const { token } = await registerCustomer('avatar-t5');

    const res = await http()
      .post(`${API}/auth/avatar`)
      .set('Authorization', `Bearer ${token}`)
      .attach('file', Buffer.alloc(5 * 1024 * 1024 + 1, 1), 'big.png');
    expect(res.status).toBe(413);
    expect((res.body as ErrorBody).error.code).toBe('FILE_TOO_LARGE');
  });

  it('T6: статика ВНЕ /api: GET /uploads/avatars/<file> → 200 image/jpeg + CORP cross-origin', async () => {
    const { token, userId } = await registerCustomer('avatar-t6');

    await http()
      .post(`${API}/auth/avatar`)
      .set('Authorization', `Bearer ${token}`)
      .attach('file', TINY_JPEG, { filename: 'avatar.jpg', contentType: 'image/jpeg' })
      .expect(201);

    const res = await http().get(`/uploads/avatars/${userId}.jpg`).expect(200);
    expect(res.headers['content-type']).toContain('image/jpeg');
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(res.body).toBeInstanceOf(Buffer);
  });

  it('T7: без токена → 401', async () => {
    const res = await http().post(`${API}/auth/avatar`).attach('file', TINY_PNG, 'avatar.png');
    expect(res.status).toBe(401);
  });
});
