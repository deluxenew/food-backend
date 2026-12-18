/**
 * E2E: R1.2a — привязка Telegram и процессор уведомлений (MockTransport, без сети).
 * Требует инфраструктуры: docker compose up -d postgres redis. Данные: seed.
 * TELEGRAM_TRANSPORT=mock форсится в beforeAll: бот/long-polling не запускается,
 * отправки пишет MockTelegramTransport; consume токена вызывается напрямую
 * (симуляция /start бота).
 *
 * T1 — link → status(false) → consume(chatId) → status(true) → повторный
 *      consume того же токена отклонён → unlink → status(false).
 * T2 — без авторизации link → 401.
 * T3 — процессор: order.created владельцу (привязан) → SENT в notification_log;
 *      повторный вызов с тем же eventId не дублирует отправку (идемпотентность).
 */
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';
import { users } from '../../src/database/schema/public/users';
import { notificationLog } from '../../src/database/schema/public/notification-log';
import { TelegramService } from '../../src/modules/notifications/telegram.service';
import { TELEGRAM_TRANSPORT, type MockTelegramTransport } from '../../src/modules/notifications/channels/telegram.transport';
import { resetConfiguration } from '../../src/config/configuration';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const PASSWORD = 'ChangeMe123!';

interface LoginBody {
  data: { accessToken: string; user: { id: string; tenantId: string | null; role: string } };
}

interface LinkBody {
  data: { url: string | null; linkToken: string; expiresAt: string };
}

let app: INestApplication;
let ownerToken: string;
let ownerUserId: string;
let tenantId: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function auth(token: string) {
  return { Authorization: `Bearer ${token}`, 'X-Tenant-Slug': SLUG };
}

describe('R1.2a: Telegram link + процессор (e2e, mock transport)', () => {
  beforeAll(async () => {
    // Throttle-счётчики Redis живут между прогонами — чистим (link лимит 5/мин).
    const { redis } = await import('../../src/database/redis');
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'throttle:*', 'COUNT', 200);
      cursor = next;
      if (keys.length) await redis.del(keys);
    } while (cursor !== '0');

    process.env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
    process.env.TELEGRAM_BOT_USERNAME = 'demo_bot';
    process.env.TELEGRAM_TRANSPORT = 'mock';
    resetConfiguration();

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();

    const login = await http().post(`${API}/auth/login`).send({ email: 'owner@demo.local', password: PASSWORD }).expect(201);
    const data = (login.body as LoginBody).data;
    ownerToken = data.accessToken;
    ownerUserId = data.user.id;
    tenantId = data.user.tenantId!;
  });

  afterAll(async () => {
    await app?.close();
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_BOT_USERNAME;
    delete process.env.TELEGRAM_TRANSPORT;
    resetConfiguration();
  });

  it('T1: link → consume → status → повтор consume отклонён → unlink', async () => {
    // Чистое состояние: отвяжем, если прошлые прогоны оставили привязку.
    await http().delete(`${API}/notifications/telegram/link`).set(auth(ownerToken)).expect(200);
    const before = await http().get(`${API}/notifications/telegram/status`).set(auth(ownerToken)).expect(200);
    expect((before.body as { data: { linked: boolean } }).data.linked).toBe(false);

    const link = await http().post(`${API}/notifications/telegram/link`).set(auth(ownerToken)).expect(201);
    const linkData = (link.body as LinkBody).data;
    expect(linkData.linkToken).toBeTruthy();
    expect(linkData.url).toBe(`https://t.me/demo_bot?start=${linkData.linkToken}`);
    expect(linkData.expiresAt).toBeTruthy();

    const telegram = app.get(TelegramService);
    const consumed = await telegram.consumeLinkToken(linkData.linkToken, '424242');
    expect(consumed.userId).toBe(ownerUserId);

    const after = await http().get(`${API}/notifications/telegram/status`).set(auth(ownerToken)).expect(200);
    expect((after.body as { data: { linked: boolean } }).data.linked).toBe(true);

    // Одноразовость: второй /start с тем же токеном — отказ.
    await expect(telegram.consumeLinkToken(linkData.linkToken, '555555')).rejects.toThrowError(/недействительна/);

    await http().delete(`${API}/notifications/telegram/link`).set(auth(ownerToken)).expect(200);
    const unlinked = await http().get(`${API}/notifications/telegram/status`).set(auth(ownerToken)).expect(200);
    expect((unlinked.body as { data: { linked: boolean } }).data.linked).toBe(false);

    const [row] = await db.select({ telegramChatId: users.telegramChatId }).from(users).where(eq(users.id, ownerUserId));
    expect(row?.telegramChatId).toBeNull();
  });

  it('T2: без авторизации link/status → 401', async () => {
    await http().post(`${API}/notifications/telegram/link`).set('X-Tenant-Slug', SLUG).expect(401);
    await http().get(`${API}/notifications/telegram/status`).set('X-Tenant-Slug', SLUG).expect(401);
  });

  it('T3: процессор шлёт владельцу один раз по eventId (идемпотентность)', async () => {
    // Привязываем владельца заново (chatId симулирует /start бота).
    const link = await http().post(`${API}/notifications/telegram/link`).set(auth(ownerToken)).expect(201);
    const telegram = app.get(TelegramService);
    await telegram.consumeLinkToken((link.body as LinkBody).data.linkToken, '777001');

    const transport = app.get(TELEGRAM_TRANSPORT) as MockTelegramTransport;
    const sentBefore = transport.sent.length;
    const eventId = `e2e-telegram-${Date.now()}`;

    const first = await telegram.handleOrderEvent({
      eventType: 'order.created',
      eventId,
      tenantId,
      payload: { orderId: 'order-x', orderNumber: 999 },
    });
    expect(first.sent).toBeGreaterThanOrEqual(1);
    expect(first.skipped).toBe(false);
    expect(transport.sent.length).toBe(sentBefore + first.sent);
    expect(transport.sent[transport.sent.length - 1]).toMatchObject({ chatId: '777001' });
    expect(transport.sent[transport.sent.length - 1]!.text).toContain('Новый заказ №999');

    const second = await telegram.handleOrderEvent({
      eventType: 'order.created',
      eventId,
      tenantId,
      payload: { orderId: 'order-x', orderNumber: 999 },
    });
    expect(second.sent).toBe(first.sent);
    expect(transport.sent.length).toBe(sentBefore + first.sent); // без дублей

    const logs = await db
      .select()
      .from(notificationLog)
      .where(and(eq(notificationLog.eventId, eventId), eq(notificationLog.channel, 'TELEGRAM')));
    expect(logs.length).toBe(first.sent);
    expect(logs.every((l) => l.status === 'SENT')).toBe(true);
  });
});
