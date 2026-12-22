/**
 * E2E: регистрация клиента паролем (связка email+телефон), вход по email и
 * телефону, восстановление пароля через email. Токен сброса перехватывается
 * подменой MailService (в БД хранится только хеш, поэтому из письма-мока).
 * Требует инфраструктуры: docker compose up -d postgres redis. Данные: seed.
 */
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';
import { passwordResetTokens } from '../../src/database/schema/public/password-reset-tokens';
import { MailService } from '../../src/common/mail/mail.service';

const API = '/api/v1';
const TENANT = 'demo-shaurma';
const NEW_PASSWORD = 'NewSecret123!';

interface AuthResponse {
  data: {
    accessToken: string;
    // S3: refresh-токен не возвращается в теле — только httpOnly-cookie.
    user: { id: string; role: string; email: string | null; phone: string | null; tenantSlug: string | null };
  };
}

let app: INestApplication;
/** Токены сброса, «отправленные» письмом (подмена MailService). */
let mailedTokens: string[] = [];

const mailCapture = {
  async send(mail: { to: string; subject: string; text: string }): Promise<void> {
    const match = mail.text.match(/token=([A-Za-z0-9_-]+)/);
    if (match) mailedTokens.push(match[1]);
  },
};

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(MailService)
    .useValue(mailCapture)
    .compile();
  app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
  app.use(express.json({ limit: '1mb' }));
  await app.init();
  await app.listen(0);
});

afterAll(async () => {
  await app?.close();
});

function http(): request.Agent {
  return request(app.getHttpServer());
}

describe('регистрация клиента и восстановление пароля (e2e)', () => {
  it('регистрирует клиента паролем, пускает по email и по телефону', async () => {
    const phone = '+7900' + String(Math.floor(Math.random() * 1e7)).padStart(7, '0');
    const email = `e2e-reset-${Date.now()}@probe.local`;
    const reg = await http()
      .post(`${API}/auth/customer-register?tenant=${TENANT}`)
      .send({ name: 'Ева Тест', email, phone, password: NEW_PASSWORD });
    expect(reg.status).toBe(201);
    const body = reg.body as AuthResponse;
    expect(body.data.user.role).toBe('CUSTOMER');
    expect(body.data.user.email).toBe(email);
    expect(body.data.user.tenantSlug).toBe(TENANT);

    const byEmail = await http().post(`${API}/auth/login`).send({ email, password: NEW_PASSWORD });
    expect(byEmail.status).toBe(201);
    expect((byEmail.body as AuthResponse).data.user.role).toBe('CUSTOMER');

    const byPhone = await http().post(`${API}/auth/login`).send({ phone, password: NEW_PASSWORD });
    expect(byPhone.status).toBe(201);
    expect((byPhone.body as AuthResponse).data.user.role).toBe('CUSTOMER');
  });

  it('восстанавливает пароль: запрос → письмо с токеном → сброс → вход с новым паролем', async () => {
    const phone = '+7800' + String(Math.floor(Math.random() * 1e7)).padStart(7, '0');
    const email = `e2e-flow-${Date.now()}@probe.local`;
    const oldPassword = 'OldSecret123!';
    const reg = await http()
      .post(`${API}/auth/customer-register?tenant=${TENANT}`)
      .send({ name: 'Рома Цикл', email, phone, password: oldPassword });
    expect(reg.status).toBe(201);
    const userId = (reg.body as AuthResponse).data.user.id;

    // Запрос ссылки по телефону — письмо уходит на почту аккаунта.
    // S4: ответ нейтрален — email аккаунта в сообщении НЕ раскрывается.
    mailedTokens = [];
    const req1 = await http().post(`${API}/auth/password-request`).send({ identifier: phone });
    expect(req1.status).toBe(201);
    const message1 = (req1.body as { data: { message: string } }).data.message;
    expect(message1).not.toContain(email);
    expect(mailedTokens).toHaveLength(1);

    // В БД только sha256-хеш, ровно одна строка на пользователя.
    const rows = await db.select().from(passwordResetTokens).where(eq(passwordResetTokens.userId, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0].tokenHash).not.toBe(mailedTokens[0]);

    // Повторный запрос гасит прежний токен (latest-only) — письма два, строк по-прежнему одна.
    const req2 = await http().post(`${API}/auth/password-request`).send({ identifier: email });
    expect(req2.status).toBe(201);
    expect(mailedTokens).toHaveLength(2);
    const rows2 = await db.select().from(passwordResetTokens).where(eq(passwordResetTokens.userId, userId));
    expect(rows2).toHaveLength(1);
    expect(rows2[0].id).not.toBe(rows[0].id);

    // Первый токен больше не действует.
    const stale = await http().post(`${API}/auth/password-reset`).send({ token: mailedTokens[0], password: 'Hack123!' });
    expect(stale.status).toBe(401);

    // Второй токен ставит новый пароль.
    const reset = await http()
      .post(`${API}/auth/password-reset`)
      .send({ token: mailedTokens[1], password: NEW_PASSWORD });
    expect(reset.status).toBe(201);
    const usedRows = await db.select().from(passwordResetTokens).where(eq(passwordResetTokens.userId, userId));
    expect(usedRows).toHaveLength(1);
    expect(usedRows[0].usedAt).not.toBeNull();

    // Повторное использование того же токена — 401.
    const reuse = await http().post(`${API}/auth/password-reset`).send({ token: mailedTokens[1], password: 'Reuse123!' });
    expect(reuse.status).toBe(401);

    // Старый пароль не работает, новый — работает.
    const oldLogin = await http().post(`${API}/auth/login`).send({ email, password: oldPassword });
    expect(oldLogin.status).toBe(401);
    const newLogin = await http().post(`${API}/auth/login`).send({ email, password: NEW_PASSWORD });
    expect(newLogin.status).toBe(201);
    expect((newLogin.body as AuthResponse).data.user.role).toBe('CUSTOMER');
  });

  it('S4: неизвестный идентификатор — нейтральный 201 без писем; мусорный токен — 401', async () => {
    mailedTokens = [];
    const unknown = await http()
      .post(`${API}/auth/password-request`)
      .send({ identifier: `nobody-${Date.now()}@probe.local` });
    // Перечисление закрыто: статус/сообщение НЕ отличаются от успешного запроса.
    expect(unknown.status).toBe(201);
    expect((unknown.body as { data: { message: string } }).data.message).toContain('аккаунт');
    expect(mailedTokens).toHaveLength(0);

    const badToken = await http()
      .post(`${API}/auth/password-reset`)
      .send({ token: 'invalid-but-long-' + 'x'.repeat(40), password: 'Xx123456!' });
    expect(badToken.status).toBe(401);
  });

  it('S4: конкурентный сброс одного токена — ровно один 201, второй 401 (атомарный claim)', async () => {
    const phone = '+7600' + String(Math.floor(Math.random() * 1e7)).padStart(7, '0');
    const email = `e2e-race-${Date.now()}@probe.local`;
    const reg = await http()
      .post(`${API}/auth/customer-register?tenant=${TENANT}`)
      .send({ name: 'Гоня Цикл', email, phone, password: 'Start123!' });
    expect(reg.status).toBe(201);

    mailedTokens = [];
    await http().post(`${API}/auth/password-request`).send({ identifier: email }).expect(201);
    const token = mailedTokens[0];

    // Две одновременно идущие мутации одного токена: claim выигрывает один.
    const [first, second] = await Promise.all([
      http().post(`${API}/auth/password-reset`).send({ token, password: 'RaceA123!' }),
      http().post(`${API}/auth/password-reset`).send({ token, password: 'RaceB123!' }),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([201, 401]);

    // Проигравший не применил свой пароль: вход работает только паролем победителя.
    const winnerPassword = first.status === 201 ? 'RaceA123!' : 'RaceB123!';
    const loserPassword = first.status === 201 ? 'RaceB123!' : 'RaceA123!';
    await http().post(`${API}/auth/login`).send({ email, password: winnerPassword }).expect(201);
    await http().post(`${API}/auth/login`).send({ email, password: loserPassword }).expect(401);
  });
});