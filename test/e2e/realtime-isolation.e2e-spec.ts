/**
 * E2E: изоляция realtime (P0) — namespaces /client и /staff.
 * Требует инфраструктуры: docker compose up -d postgres redis.
 * Данные: seed (demo-shaurma, costroma-grill, пароль ChangeMe123!).
 *
 * Проверяем:
 *  T1 — гость /client без подписки НЕ получает события чужого/любого заказа;
 *  T2 — гость с orderToken получает ТОЛЬКО проекцию своего заказа (без customerId);
 *  T3 — order:subscribe: неверный токен → FORBIDDEN, верный → ok и события;
 *  T4 — staff-JWT на /client отклоняется (error:auth + disconnect);
 *  T5 — /staff: события costroma не видны персоналу demo (cross-tenant);
 *  T6 — sync:resume: /client — только свои заказы (проекция), пустой scope → [];
 *  T7 — L2: CUSTOMER-JWT-only order:subscribe — свой заказ ok (proof по email),
 *        чужой заказ (без customer_id) → FORBIDDEN.
 *  T8 — A3: passwordless-гость (customerEntry) НЕ подписывается по email-proof
 *        (свой заказ без orderToken → FORBIDDEN); с orderToken — ok.
 */
import { randomInt, randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { io, type Socket } from 'socket.io-client';
import { isNull, sql } from 'drizzle-orm';
import { AppModule } from '../../src/app.module';
import { resetConfiguration } from '../../src/config/configuration';
import { db } from '../../src/database/connection';
import { outboxEvents } from '../../src/database/schema/public/outbox-events';

const API = '/api/v1';
const PASSWORD = 'ChangeMe123!';

interface MenuResponse {
  data: Array<{ products: Array<{ id: string }> }>;
}

interface OrderResponse {
  data: {
    id: string;
    orderNumber: number;
    version: number;
    customerAccessToken?: string;
  };
}

interface LoginResponse {
  data: { accessToken: string };
}

interface ResumeResponse {
  events: Array<{
    sequence: number;
    eventType: string;
    aggregateType: string;
    aggregateId: string;
    payload: Record<string, unknown>;
    createdAt: string;
  }>;
}

interface AckResponse {
  ok: boolean;
  code?: string;
}

interface StatusPayload {
  orderId: string;
  orderNumber: number;
  from: string;
  to: string;
  /** Курсор resync (sequence строки outbox) — есть у всех live-пayload'ов. */
  sequence: number;
}

let app: INestApplication;
let port: number;
const sockets: Socket[] = [];

function http(): request.Agent {
  return request(app.getHttpServer());
}

async function login(email: string): Promise<string> {
  const res = await http().post(`${API}/auth/login`).send({ email, password: PASSWORD }).expect(201);
  return (res.body as LoginResponse).data.accessToken;
}

async function createOrder(slug: string, customerPhone?: string): Promise<OrderResponse['data']> {
  const menuRes = await http().get(`${API}/menu`).set('X-Tenant-Slug', slug).expect(200);
  const productId = (menuRes.body as MenuResponse).data[0]!.products[0]!.id;
  const res = await http()
    .post(`${API}/orders`)
    .set('X-Tenant-Slug', slug)
    .set('Idempotency-Key', randomUUID())
    // quantity=2: сумма ≥ minOrder точки (300.00 в сее).
    .send({
      orderType: 'TAKEAWAY',
      items: [{ productId, quantity: 2 }],
      ...(customerPhone ? { customerPhone } : {}),
    })
    .expect(201);
  return (res.body as OrderResponse).data;
}

/** Подключение к namespace; резолв на 'connect' (auth проверяется на уровне приложения). */
function connect(namespace: string, auth: Record<string, string>): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(`http://127.0.0.1:${port}${namespace}`, {
      auth,
      transports: ['websocket'],
      reconnection: false,
      timeout: 5000,
    });
    sockets.push(socket);
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', (err) => reject(err));
  });
}

/** Collect доменных событий (hb:ping и error:* исключаются). */
function collect(socket: Socket): Array<{ event: string; payload: Record<string, unknown> }> {
  const seen: Array<{ event: string; payload: Record<string, unknown> }> = [];
  socket.onAny((event: string, payload: unknown) => {
    if (event === 'hb:ping' || event.startsWith('error:')) return;
    seen.push({ event, payload: (payload ?? {}) as Record<string, unknown> });
  });
  return seen;
}

function once<T>(socket: Socket, event: string, timeoutMs = 10_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Таймаут ожидания события ${event}`)), timeoutMs);
    socket.once(event, (data: T) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('изоляция realtime (e2e)', () => {
  let ownerDemoToken: string;
  let ownerCostromaToken: string;
  let demoOrder: OrderResponse['data'];
  let costromaOrder: OrderResponse['data'];
  let staffDemo: Socket;
  let staffSeen: Array<{ event: string; payload: Record<string, unknown> }>;
  /** Курсор staff-resume: максимальный sequence на момент старта тестов. */
  let resumeCursor = 0;

  beforeAll(async () => {
    process.env.SMTP_ENABLED = 'false';
    resetConfiguration();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(
      express.json({
        limit: '1mb',
        verify: (req, _res, buf) => {
          (req as express.Request).rawBody = buf;
        },
      }),
    );
    await app.init();
    await app.listen(0);
    const address = app.getHttpServer().address();
    port = typeof address === 'object' && address ? address.port : 0;

    ownerDemoToken = await login('owner@demo.local');
    ownerCostromaToken = await login('owner@costroma.local');
    demoOrder = await createOrder('demo-shaurma');
    costromaOrder = await createOrder('costroma-grill');

    // Реально ждём дренаж outbox: события от предыдущих e2e-прогонов (их
    // приложение могло закрыться раньше) не должны попадать в наши сессии
    // и ломать ожидания «первого» события.
    for (let i = 0; i < 75; i++) {
      const pending = await db
        .select({ id: outboxEvents.id })
        .from(outboxEvents)
        .where(isNull(outboxEvents.dispatchedAt))
        .limit(1);
      if (pending.length === 0) break;
      await sleep(200);
    }

    // Курсор для staff-resume: события пишутся только нашими тестами после
    // этого момента — старый бэклог не вытеснит окно RESUME_LIMIT (200).
    // ВАЖНО: MAX(bigint) через raw SQL прилетает строкой (node-pg); Number()
    // обязателен — иначе гейтвей (typeof === 'number') подставит 0 и resume
    // вернёт первый 200 старых событий бэклога, а не наши.
    const [maxRow] = await db
      .select({ seq: sql<number>`COALESCE(MAX(${outboxEvents.sequence}), 0)` })
      .from(outboxEvents);
    resumeCursor = Number(maxRow?.seq ?? 0);
  });

  afterAll(async () => {
    for (const socket of sockets) socket.disconnect();
    await app?.close();
  });

  it('T1: гость /client без подписки не получает события заказа (контроль: персонал получает)', async () => {
    staffDemo = await connect('/staff', { token: ownerDemoToken });
    staffSeen = collect(staffDemo);

    const guestIdle = await connect('/client', { tenantSlug: 'demo-shaurma' });
    const guestSeen = collect(guestIdle);

    await http()
      .patch(`${API}/orders/${demoOrder.id}/status`)
      .set('Authorization', `Bearer ${ownerDemoToken}`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .send({ status: 'CONFIRMED', version: demoOrder.version })
      .expect(200);

    // Контроль: событие ушло диспетчером и дошло до персонала demo.
    const evt = await once<StatusPayload>(staffDemo, 'order:status_changed');
    expect(evt.orderId).toBe(demoOrder.id);

    // Диспетчер обработал событие (staff-эмитт и клиентская проекция — в одном handle()).
    await sleep(1000);
    expect(guestSeen.filter((e) => e.payload.orderId === demoOrder.id)).toHaveLength(0);
  });

  it('T2: гость с orderToken получает проекцию своего заказа (без customerId)', async () => {
    const guest = await connect('/client', {
      tenantSlug: 'demo-shaurma',
      orderId: demoOrder.id,
      orderToken: demoOrder.customerAccessToken ?? '',
    });
    const seen = collect(guest);

    await http()
      .patch(`${API}/orders/${demoOrder.id}/status`)
      .set('Authorization', `Bearer ${ownerDemoToken}`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .send({ status: 'COOKING', version: demoOrder.version + 1 })
      .expect(200);

    const payload = await once<StatusPayload>(guest, 'order:status_changed');
    expect(payload).toEqual(
      expect.objectContaining({
        orderId: demoOrder.id,
        orderNumber: demoOrder.orderNumber,
        from: 'CONFIRMED',
        to: 'COOKING',
      }),
    );
    // Курсор resync: live-пayload несёт sequence (монотонный номер outbox).
    expect(typeof payload.sequence).toBe('number');
    // Whitelist-проекция: customerId и прочие служебные поля наружу не попали.
    expect(payload).not.toHaveProperty('customerId');
    expect(seen.every((e) => !('customerId' in e.payload))).toBe(true);
  });

  it('T3: order:subscribe — неверный токен FORBIDDEN, верный подписывает', async () => {
    const guest = await connect('/client', { tenantSlug: 'demo-shaurma' });
    const seen = collect(guest);

    const badAck = await new Promise<AckResponse>((resolve) => {
      guest.emit('order:subscribe', { orderId: demoOrder.id, token: 'wrong-token' }, resolve);
    });
    expect(badAck).toEqual({ ok: false, code: 'FORBIDDEN' });

    const goodAck = await new Promise<AckResponse>((resolve) => {
      guest.emit('order:subscribe', { orderId: demoOrder.id, token: demoOrder.customerAccessToken }, resolve);
    });
    expect(goodAck).toEqual({ ok: true });

    // Событие после верной подписки приходит; после неверной — не приходило.
    await http()
      .patch(`${API}/orders/${demoOrder.id}/status`)
      .set('Authorization', `Bearer ${ownerDemoToken}`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .send({ status: 'READY', version: demoOrder.version + 2 })
      .expect(200);

    const payload = await once<StatusPayload>(guest, 'order:status_changed');
    expect(payload.to).toBe('READY');
    // До подписки клиент не получил ничего по этому заказу.
    expect(seen.filter((e) => e.payload.orderId === demoOrder.id)).toHaveLength(1);
  });

  it('T4: staff-JWT на /client отклоняется (error:auth + disconnect)', async () => {
    // Сервер шлёт CONNECT-ack и error:auth в одном пакетном дрэйне (путь
    // отказа синхронный), поэтому слушатели должны быть зарегистрированы
    // ДО резолва connect — иначе событие обработается раньше регистрации.
    const seen: string[] = [];
    let disconnected = false;
    const bad = io(`http://127.0.0.1:${port}/client`, {
      auth: { token: ownerDemoToken },
      transports: ['websocket'],
      reconnection: false,
      timeout: 5000,
    });
    sockets.push(bad);
    bad.onAny((event: string) => seen.push(event));
    bad.on('disconnect', () => {
      disconnected = true;
    });
    await new Promise<void>((resolve) => {
      bad.on('connect', () => resolve());
      bad.on('connect_error', () => resolve());
      bad.on('disconnect', () => resolve());
    });
    await sleep(300); // даём доработать пакетному дрэйну сервера
    expect(seen).toContain('error:auth');
    expect(disconnected).toBe(true);
  });

  it('T5: /staff — персонал demo не видит события costroma-grill', async () => {
    const staffCostroma = await connect('/staff', { token: ownerCostromaToken });
    const costromaSeen = collect(staffCostroma);

    await http()
      .patch(`${API}/orders/${costromaOrder.id}/status`)
      .set('Authorization', `Bearer ${ownerCostromaToken}`)
      .set('X-Tenant-Slug', 'costroma-grill')
      .send({ status: 'CONFIRMED', version: costromaOrder.version })
      .expect(200);

    const evt = await once<StatusPayload>(staffCostroma, 'order:status_changed');
    expect(evt.orderId).toBe(costromaOrder.id);

    await sleep(1000);
    expect(staffSeen.filter((e) => e.payload.orderId === costromaOrder.id)).toHaveLength(0);
    expect(costromaSeen.filter((e) => e.payload.orderId === demoOrder.id)).toHaveLength(0);
  });

  it('T6: sync:resume — /client только свои заказы, пустой scope — пусто', async () => {
    // Гость, подписанный на свой заказ: только его события, только проекции.
    const guest = await connect('/client', {
      tenantSlug: 'demo-shaurma',
      orderId: demoOrder.id,
      orderToken: demoOrder.customerAccessToken ?? '',
    });
    guest.emit('sync:resume', { sequence: 0 });
    const resumed = await once<ResumeResponse>(guest, 'sync:events');
    expect(resumed.events.length).toBeGreaterThan(0);
    expect(resumed.events.every((e) => e.aggregateId === demoOrder.id)).toBe(true);
    // Проекция: customerId в payload нет ни у одного события.
    expect(resumed.events.every((e) => !('customerId' in (e.payload ?? {})))).toBe(true);

    // Гость без подписок: пустой scope — БД не дёргаем, events пустые.
    const idle = await connect('/client', { tenantSlug: 'demo-shaurma' });
    idle.emit('sync:resume', { sequence: 0 });
    const empty = await once<ResumeResponse>(idle, 'sync:events');
    expect(empty.events).toHaveLength(0);

    // Персонал demo: resume по всему тенанту (сырые события). Курсор — от
    // момента старта тестов: RESUME_LIMIT (200, ASC) не вытеснит свежие события.
    staffDemo.emit('sync:resume', { sequence: resumeCursor });
    const staffResumed = await once<ResumeResponse>(staffDemo, 'sync:events');
    expect(staffResumed.events.some((e) => e.aggregateId === demoOrder.id)).toBe(true);
    // Чужой тенант в scope персонала demo не попал.
    expect(staffResumed.events.some((e) => e.aggregateId === costromaOrder.id)).toBe(false);
  });

  it('T7: CUSTOMER-JWT-only подписка — свой заказ ok, чужой FORBIDDEN (L2)', async () => {
    // Уникальная личность прогона: email и телефон платформы уникальны.
    let digits = '';
    for (let i = 0; i < 10; i++) digits += String(randomInt(0, 10));
    const phone = `+7${digits}`;
    const email = `t7-${randomUUID().replace(/-/g, '')}@example.com`;

    const regRes = await http()
      .post(`${API}/auth/customer-register?tenant=demo-shaurma`)
      .send({ name: 'T7 Клиент', email, phone, password: PASSWORD })
      .expect(201);
    const customerToken = (regRes.body as LoginResponse).data.accessToken;

    // Заказ с телефоном клиента: customerId = карточка (email из регистрации).
    const myOrder = await createOrder('demo-shaurma', phone);

    // JWT-only handshake: ни tenantSlug, ни orderToken (L2).
    const customer = await connect('/client', { token: customerToken });
    const seen = collect(customer);

    // Свой заказ без token — proof владения по email из JWT.
    const ownAck = await new Promise<AckResponse>((resolve) => {
      customer.emit('order:subscribe', { orderId: myOrder.id }, resolve);
    });
    expect(ownAck).toEqual({ ok: true });

    // Чужой заказ (demoOrder без customer_id) — FORBIDDEN.
    const foreignAck = await new Promise<AckResponse>((resolve) => {
      customer.emit('order:subscribe', { orderId: demoOrder.id }, resolve);
    });
    expect(foreignAck).toEqual({ ok: false, code: 'FORBIDDEN' });

    // Событие своего заказа доходит после подписки; чужого — нет.
    await http()
      .patch(`${API}/orders/${myOrder.id}/status`)
      .set('Authorization', `Bearer ${ownerDemoToken}`)
      .set('X-Tenant-Slug', 'demo-shaurma')
      .send({ status: 'CONFIRMED', version: myOrder.version })
      .expect(200);

    const payload = await once<StatusPayload>(customer, 'order:status_changed');
    expect(payload.orderId).toBe(myOrder.id);
    expect(payload.to).toBe('CONFIRMED');
    expect(seen.filter((e) => e.payload.orderId === demoOrder.id)).toHaveLength(0);
  });

  it('T8: passwordless-гость не подписывается по email-proof; orderToken работает (A3)', async () => {
    // Гость через OTP (R1.2b): passwordHash NULL → emailVerified=false в JWT.
    // Email карточки совпадает с email JWT, но email-proof для passwordless
    // НЕ работает (аккаунт мог быть создан по чужому телефону).
    let digits = '';
    for (let i = 0; i < 10; i++) digits += String(randomInt(0, 10));
    const phone = `+7${digits}`;
    const email = `t8-${randomUUID().replace(/-/g, '')}@example.com`;

    const otpReq = await http()
      .post(`${API}/auth/otp-request`)
      .send({ identifier: phone, tenant: 'demo-shaurma', email })
      .expect(201);
    const otpCode = (otpReq.body as { data: { code?: string } }).data.code!;
    const entryRes = await http()
      .post(`${API}/auth/otp-verify`)
      .send({ identifier: phone, code: otpCode, tenant: 'demo-shaurma', name: 'T8 Гость' })
      .expect(201);
    const guestToken = (entryRes.body as LoginResponse).data.accessToken;

    // Заказ с телефоном гостя: customerId = карточка (email из OTP-создания).
    const myOrder = await createOrder('demo-shaurma', phone);

    // JWT-only handshake гостя (роль CUSTOMER, tenantId есть — подключение ok).
    const guest = await connect('/client', { token: guestToken });

    // Свой заказ БЕЗ orderToken: email-proof недоступен passwordless → FORBIDDEN.
    const deniedAck = await new Promise<AckResponse>((resolve) => {
      guest.emit('order:subscribe', { orderId: myOrder.id }, resolve);
    });
    expect(deniedAck).toEqual({ ok: false, code: 'FORBIDDEN' });

    // Контроль: с orderToken из ответа создания заказа — подписка работает.
    const allowedAck = await new Promise<AckResponse>((resolve) => {
      guest.emit('order:subscribe', { orderId: myOrder.id, token: myOrder.customerAccessToken }, resolve);
    });
    expect(allowedAck).toEqual({ ok: true });
  });
});