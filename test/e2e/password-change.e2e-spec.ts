/**
 * E2E: O2 — смена и установка пароля (POST /auth/password-change, /auth/password-set).
 * Требует инфраструктуры: docker compose up -d postgres redis.
 *
 * T1 — смена: неверный current → 401; верный → 201 {user.hasPassword=true};
 *      чужая refresh-семья погашена, текущая жива (me/prev access работает);
 *      старый пароль не работает, новый работает; аудит password.changed без хеша.
 * T2 — валидация: новый пароль <8 → 422; гость на password-change → 422.
 * T3 — установка гостем: 201, hasPassword=true, scrypt-хеш в БД, чужая семья
 *      погашена, текущая жива; гостевой вход по тому же телефону → 401,
 *      вход по новому паролю → 201; аудит password.set.
 * T4 — password-set у парольного аккаунта → 422; без авторизации → 401.
 * T5 (F2/F3) — ручная смена гасит прежний reset-токен; ответ несёт свежий
 *      accessToken (emailVerified=true — декодируем payload без верификации).
 * T6 (F4) — logout текущей семьи → смена пароля гасит и чужие семьи (фолбэк).
 * Замечание: на обоих эндпоинтах throttle 10/мин — запросов ≤8 на эндпоинт.
 */
import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { resetConfiguration } from '../../src/config/configuration';
import { db } from '../../src/database/connection';
import { refreshTokens } from '../../src/database/schema/public/refresh-tokens';
import { users } from '../../src/database/schema/public/users';
import { auditLogs } from '../../src/database/schema/public/audit-logs';
import { passwordResetTokens } from '../../src/database/schema/public/password-reset-tokens';
import { TokensService } from '../../src/modules/auth/tokens.service';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const PASSWORD = 'OldSecret123!';
const NEW_PASSWORD = 'NewSecret123!';

interface ErrorBody {
  error: { code: string };
}

interface UserBody {
  data: {
    accessToken?: string;
    user: {
      id: string;
      role: string;
      email: string | null;
      phone: string | null;
      tenantId: string | null;
      hasPassword: boolean;
    };
  };
}

interface Session {
  token: string;
  refreshToken: string;
  userId: string;
  tenantId: string | null;
  email: string | null;
  phone: string;
}

let app: INestApplication;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function uniquePhone(): string {
  let digits = '';
  for (let i = 0; i < 10; i++) digits += String(Math.floor(Math.random() * 10));
  return `+7${digits}`;
}

function uniqueEmail(prefix: string): string {
  return `${prefix}-${randomUUID().replace(/-/g, '')}@example.com`;
}

/** S3: refresh-токен живёт в httpOnly-cookie — достаём из Set-Cookie. */
function refreshCookieOf(res: request.Response): string {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const cookie of list) {
    const match = /^refresh_token=([^;]+)/.exec(cookie);
    if (match) return decodeURIComponent(match[1]!);
  }
  throw new Error('Set-Cookie refresh_token не установлен');
}

async function registerCustomer(prefix: string): Promise<Session> {
  const email = uniqueEmail(prefix);
  const phone = uniquePhone();
  const res = await http()
    .post(`${API}/auth/customer-register?tenant=${SLUG}`)
    .send({ name: `${prefix} Клиент`, email, phone, password: PASSWORD })
    .expect(201);
  const body = (res.body as UserBody).data;
  return {
    token: body.accessToken!,
    refreshToken: refreshCookieOf(res),
    userId: body.user.id,
    tenantId: body.user.tenantId,
    email,
    phone,
  };
}

async function guestEntry(prefix: string): Promise<Session> {
  const phone = uniquePhone();
  const email = uniqueEmail(prefix);
  const req = await http()
    .post(`${API}/auth/otp-request`)
    .send({ identifier: phone, tenant: SLUG, email })
    .expect(201);
  const code = (req.body as { data: { code?: string } }).data.code!;
  const res = await http()
    .post(`${API}/auth/otp-verify`)
    .send({ identifier: phone, code, tenant: SLUG, name: `${prefix} Гость` })
    .expect(201);
  const body = (res.body as UserBody).data;
  return {
    token: body.accessToken!,
    refreshToken: refreshCookieOf(res),
    userId: body.user.id,
    tenantId: body.user.tenantId,
    email: body.user.email,
    phone,
  };
}

/** Ещё одна refresh-семья того же пользователя (другое устройство). */
async function issueOtherFamily(session: Session, hasPassword: boolean): Promise<string> {
  const familyId = randomUUID();
  await app.get(TokensService).issuePair(
    {
      id: session.userId,
      role: 'CUSTOMER',
      tenantId: session.tenantId,
      email: session.email,
      name: 'Другое устройство',
      passwordHash: hasPassword ? 'scrypt$32768$8$1$salt$hash' : null,
    },
    {},
    familyId,
  );
  return familyId;
}

/** Активные/погашенные строки refresh-токенов пользователя. */
async function tokenRows(userId: string) {
  return db.select().from(refreshTokens).where(eq(refreshTokens.userId, userId));
}

/** Проверка: чужая семья погашена, текущая (по refresh-токену) жива. */
function expectOnlyCurrentFamilyAlive(
  rows: Awaited<ReturnType<typeof tokenRows>>,
  currentRefreshToken: string,
  otherFamilyId: string,
): void {
  const hash = app.get(TokensService).hashToken(currentRefreshToken);
  const current = rows.find((r) => r.tokenHash === hash)!;
  expect(current).toBeDefined();
  expect(current.familyId).not.toBe(otherFamilyId);
  expect(rows.filter((r) => r.familyId === current.familyId).every((r) => r.revokedAt === null)).toBe(true);
  expect(rows.filter((r) => r.familyId === otherFamilyId).every((r) => r.revokedAt !== null)).toBe(true);
}

/** Декодировать payload JWT без верификации (только для ассертов claim'ов). */
function decodeJwtPayload(token: string): Record<string, unknown> {
  const part = token.split('.')[1]!;
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
}

describe('O2: смена и установка пароля (e2e)', () => {
  beforeAll(async () => {
    // Throttle-счётчики Redis живут между прогонами — чистим (как в profile-update e2e).
    const { redis } = await import('../../src/database/redis');
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'throttle:*', 'COUNT', 200);
      cursor = next;
      if (keys.length) await redis.del(keys);
    } while (cursor !== '0');

    process.env.SMTP_ENABLED = 'false';
    resetConfiguration();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('T1: смена пароля — 401 на неверный current, 201 на верный; чужая семья гаснет, текущая жива', async () => {
    const session = await registerCustomer('pw-change');
    const otherFamily = await issueOtherFamily(session, true);
    expect(new Set((await tokenRows(session.userId)).map((r) => r.familyId)).size).toBe(2);

    const bad = await http()
      .post(`${API}/auth/password-change`)
      .set('Authorization', `Bearer ${session.token}`)
      .send({ currentPassword: 'DefinitelyWrong!', newPassword: NEW_PASSWORD });
    expect(bad.status).toBe(401);
    expect((bad.body as ErrorBody).error.code).toBe('UNAUTHORIZED');

    const res = await http()
      .post(`${API}/auth/password-change`)
      .set('Authorization', `Bearer ${session.token}`)
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(201);
    expect((res.body as UserBody).data.user.hasPassword).toBe(true);
    // F3: в ответе свежий accessToken той же семьи (emailVerified=true).
    const freshAccess = (res.body as UserBody).data.accessToken;
    expect(freshAccess).toBeTruthy();
    expect(decodeJwtPayload(freshAccess!).emailVerified).toBe(true);
    expect(decodeJwtPayload(freshAccess!).familyId).toBeTruthy();
    expect(JSON.stringify(res.body)).not.toContain(NEW_PASSWORD);
    expect(JSON.stringify(res.body)).not.toContain('scrypt');

    expectOnlyCurrentFamilyAlive(await tokenRows(session.userId), session.refreshToken, otherFamily);

    // Текущий access-токен продолжает работать (семью не гасили).
    const me = await http().get(`${API}/auth/me`).set('Authorization', `Bearer ${session.token}`).expect(200);
    expect((me.body as UserBody).data.user.hasPassword).toBe(true);

    // Старый пароль не работает; новый работает.
    await http().post(`${API}/auth/login`).send({ email: session.email, password: PASSWORD }).expect(401);
    await http().post(`${API}/auth/login`).send({ email: session.email, password: NEW_PASSWORD }).expect(201);

    // Аудит: только hasPassword, без хеша.
    const logs = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.userId, session.userId), eq(auditLogs.action, 'password.changed')));
    expect(logs.length).toBe(1);
    expect(logs[0]!.changes).toEqual({ before: { hasPassword: true }, after: { hasPassword: true } });
    expect(JSON.stringify(logs[0]!.changes)).not.toContain('scrypt');
  });

  it('T2: валидация — новый пароль <8 → 422; гость на password-change → 422', async () => {
    const passwordAccount = await registerCustomer('pw-short');
    const short = await http()
      .post(`${API}/auth/password-change`)
      .set('Authorization', `Bearer ${passwordAccount.token}`)
      .send({ currentPassword: PASSWORD, newPassword: 'short' });
    expect(short.status).toBe(422);
    expect((short.body as ErrorBody).error.code).toBe('VALIDATION_ERROR');

    const guest = await guestEntry('pw-guest-change');
    const wrong = await http()
      .post(`${API}/auth/password-change`)
      .set('Authorization', `Bearer ${guest.token}`)
      .send({ currentPassword: 'anything', newPassword: NEW_PASSWORD });
    expect(wrong.status).toBe(422);
    expect((wrong.body as ErrorBody).error.code).toBe('VALIDATION_ERROR');
  });

  it('T3: установка пароля гостем — 201, hasPassword=true, чужая семья гаснет, текущая жива', async () => {
    const guest = await guestEntry('pw-set');
    const otherFamily = await issueOtherFamily(guest, false);
    expect(new Set((await tokenRows(guest.userId)).map((r) => r.familyId)).size).toBe(2);

    const res = await http()
      .post(`${API}/auth/password-set`)
      .set('Authorization', `Bearer ${guest.token}`)
      .send({ newPassword: NEW_PASSWORD })
      .expect(201);
    expect((res.body as UserBody).data.user.hasPassword).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain(NEW_PASSWORD);

    // В БД scrypt-хеш (не открытый пароль).
    const rows = await db.select().from(users).where(eq(users.id, guest.userId));
    expect(rows[0]!.passwordHash).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(rows[0]!.passwordHash).not.toContain(NEW_PASSWORD);

    expectOnlyCurrentFamilyAlive(await tokenRows(guest.userId), guest.refreshToken, otherFamily);

    // Текущая сессия видит апгрейд; легаси customer-entry закрыт (410, R1.2b);
    // вход по паролю открыт.
    const me = await http().get(`${API}/auth/me`).set('Authorization', `Bearer ${guest.token}`).expect(200);
    expect((me.body as UserBody).data.user.hasPassword).toBe(true);
    await http()
      .post(`${API}/auth/customer-entry?tenant=${SLUG}`)
      .send({ name: 'Повтор', phone: guest.phone })
      .expect(410);
    await http().post(`${API}/auth/login`).send({ phone: guest.phone, password: NEW_PASSWORD }).expect(201);

    const logs = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.userId, guest.userId), eq(auditLogs.action, 'password.set')));
    expect(logs.length).toBe(1);
    expect(logs[0]!.changes).toEqual({ before: { hasPassword: false }, after: { hasPassword: true } });
    expect(JSON.stringify(logs[0]!.changes)).not.toContain(NEW_PASSWORD);
  });

  it('T4: password-set у парольного аккаунта → 422; без авторизации оба → 401', async () => {
    const passwordAccount = await registerCustomer('pw-deny-set');
    const set = await http()
      .post(`${API}/auth/password-set`)
      .set('Authorization', `Bearer ${passwordAccount.token}`)
      .send({ newPassword: NEW_PASSWORD });
    expect(set.status).toBe(422);
    expect((set.body as ErrorBody).error.code).toBe('VALIDATION_ERROR');

    const change = await http().post(`${API}/auth/password-change`).send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(change.status).toBe(401);
    const noAuthSet = await http().post(`${API}/auth/password-set`).send({ newPassword: NEW_PASSWORD });
    expect(noAuthSet.status).toBe(401);
  });

  it('T5 (F2/F3): ручная смена гасит прежний reset-токен; свежий accessToken с emailVerified', async () => {
    const session = await registerCustomer('pw-reset-dead');
    // Прежняя ссылка сброса (plaintext известен тесту; в БД только sha256).
    const resetToken = `test-reset-${randomUUID()}`;
    await db.insert(passwordResetTokens).values({
      userId: session.userId,
      tokenHash: createHash('sha256').update(resetToken).digest('hex'),
      expiresAt: new Date(Date.now() + 30 * 60_000),
    });

    const res = await http()
      .post(`${API}/auth/password-change`)
      .set('Authorization', `Bearer ${session.token}`)
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(201);
    const freshAccess = (res.body as UserBody).data.accessToken;
    expect(freshAccess).toBeTruthy();
    expect(decodeJwtPayload(freshAccess!).emailVerified).toBe(true);

    const rows = await db.select().from(passwordResetTokens).where(eq(passwordResetTokens.userId, session.userId));
    expect(rows).toHaveLength(0);
    const reuse = await http()
      .post(`${API}/auth/password-reset`)
      .send({ token: resetToken, password: 'ReusePass123!' });
    expect(reuse.status).toBe(401);
  });

  it('T6 (F4): logout текущей семьи → смена пароля гасит и чужие семьи', async () => {
    const session = await registerCustomer('pw-f4');
    const otherFamilyId = await issueOtherFamily(session, true);
    const pair = await app.get(TokensService).issuePair(
      {
        id: session.userId,
        role: 'CUSTOMER',
        tenantId: session.tenantId,
        email: session.email,
        name: 'Третье устройство',
        passwordHash: 'scrypt$32768$8$1$salt$hash',
      },
      {},
      otherFamilyId,
    );

    // Logout текущей семьи: её refresh мёртв, access-JWT ещё валиден.
    await http().post(`${API}/auth/logout`).set('X-Requested-With', 'e2e').send({ refreshToken: session.refreshToken }).expect(201);

    await http()
      .post(`${API}/auth/password-change`)
      .set('Authorization', `Bearer ${session.token}`)
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(201);

    // Фолбэк сработал: чужая семья тоже погашена.
    const rows = await tokenRows(session.userId);
    expect(rows.filter((r) => r.familyId === otherFamilyId).every((r) => r.revokedAt !== null)).toBe(true);
    const refresh = await http().post(`${API}/auth/refresh`).set('X-Requested-With', 'e2e').send({ refreshToken: pair.refreshToken });
    expect(refresh.status).toBe(401);
  });
});
