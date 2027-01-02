/**
 * E2E: K1 «Ответственная доставка» — допуск курьера.
 * Требует инфраструктуры: docker compose up -d postgres redis. Данные: seed
 * (demo-shaurma, owner@demo.local TENANT_OWNER, staff@demo.local STAFF).
 *
 * T1 — register: без agreementVersion → 422; дубликат email → 409; дубликат
 *      телефона → 409.
 * T2 — валидная регистрация → 201: courier.approval='PENDING', user.role=
 *      'COURIER', workReady=false; заявка видна владельцу в ?approval=PENDING
 *      (userId совпадает с ответом); профиль нового курьера без токена → 401.
 * T3 — approve (owner) → APPROVED + approvedAt; повторный approve → 409;
 *      STAFF на approve → 403 (роль только OWNER/MANAGER).
 * T4 — reject с причиной → REJECTED + blockedReason=причина; reject без
 *      причины → 422; повторный reject → 409.
 * T5 — block (только owner) → BLOCKED + журнал courier_sanctions (MANUAL_BLOCK,
 *      открытая запись); профиль курьера BLOCKED; ready=true → 403
 *      COURIER_NOT_APPROVED; unblock (owner) → APPROVED + санкция закрыта
 *      (resolved_at/resolved_by); повторный unblock → 409; unblock не-заблокированного → 409.
 * T6 — зона: APPROVED-курьер PUT валидный полигон внутри зоны доставки → 200;
 *      профиль отдаёт workZone/zoneUpdatedAt; полигон вне зоны → 422
 *      WORK_ZONE_INVALID (details.code=ZONE_NO_DELIVERY_INTERSECTION);
 *      самопересечение → 422 (details.code=ZONE_SELF_INTERSECTS).
 * T7 — готовность: APPROVED без зоны → 422 WORK_ZONE_REQUIRED; после зоны
 *      ready=true → workReady=true; ready=false → false.
 * Ограничение: 409 COURIER_ACTIVE_DELIVERY (смена зоны при активной доставке)
 *      в e2e не покрывается — требует полного заказа с назначением; логика
 *      в updateCourierZone и unit-независима, проверена ревью кода.
 */
import { randomInt } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';
import { withTenantTx } from '../../src/database/with-tenant-tx';
import { tenants } from '../../src/database/schema/public/tenants';
import { users } from '../../src/database/schema/public/users';
import { courierSanctions } from '../../src/database/schema/tenant/courier-sanctions';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const PASSWORD = 'ChangeMe123!';

interface CourierProfile {
  id: string;
  userId: string | null;
  name: string;
  phone: string;
  status: string;
  approval: string;
  transportType: string;
  workReady: boolean;
  workZone: unknown;
  zoneUpdatedAt: string | null;
  agreementVersion: string | null;
  agreedAt: string | null;
  approvedAt: string | null;
  blockedReason: string | null;
  stats: { assignedTotal: number; deliveredTotal: number; ratingHundredths: number | null; activeDeliveryId: string | null };
}

interface RegisterBody {
  data: { accessToken: string; expiresIn: number; user: { id: string; email: string; role: string; tenantId: string }; courier: CourierProfile };
}

interface ListItemBody {
  data: Array<{ id: string; userId: string | null; approval: string; blockedReason: string | null; approvedAt: string | null }>;
}

interface ErrorBody {
  error: { code: string; message: string; details: unknown };
}

let app: INestApplication;
let ownerToken: string;
let staffToken: string;
let ownerUserId: string;
let tenantId: string;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function randomPhone(): string {
  let digits = '';
  for (let i = 0; i < 10; i++) digits += String(randomInt(0, 10));
  return `+7${digits}`;
}

async function login(email: string): Promise<string> {
  const res = await http().post(`${API}/auth/login`).send({ email, password: PASSWORD }).expect(201);
  const body = res.body as { data: { accessToken: string } };
  return body.data.accessToken;
}

/** Уникальный email для прогонов на одной БД (время + счётчик). */
let emailSeq = 0;
function uniqueEmail(): string {
  emailSeq += 1;
  return `k1_${Date.now()}_${emailSeq}@demo.local`;
}

interface RegisterInput {
  email: string;
  phone: string;
  name?: string;
  transportType?: string;
  agreementVersion?: string;
  password?: string;
}

function register(input: RegisterInput): request.Test {
  const body: Record<string, unknown> = {
    email: input.email,
    password: input.password ?? PASSWORD,
    name: input.name ?? 'Курьер K1',
    phone: input.phone,
  };
  if (input.transportType !== undefined) body.transportType = input.transportType;
  if (input.agreementVersion !== undefined) body.agreementVersion = input.agreementVersion;
  else body.agreementVersion = 'v1';
  return http().post(`${API}/courier/register`).set('X-Tenant-Slug', SLUG).send(body);
}

/** Замкнутый квадрат [lon0,lat0]→[lon0+d,lat0+d]. */
function square(lon0: number, lat0: number, d: number) {
  return {
    type: 'Polygon',
    coordinates: [[[lon0, lat0], [lon0 + d, lat0], [lon0 + d, lat0 + d], [lon0, lat0 + d], [lon0, lat0]]],
  };
}

/** Валидная зона внутри демо-зоны доставки (37.5–37.62 × 55.7–55.78). */
const VALID_ZONE = square(37.55, 55.72, 0.02);

describe('K1: допуск курьера — заявка, решения, зона, готовность (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
    const [tenant] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, SLUG)).limit(1);
    tenantId = tenant!.id;
    const [owner] = await db.select({ id: users.id }).from(users).where(eq(users.email, 'owner@demo.local')).limit(1);
    ownerUserId = owner!.id;
    ownerToken = await login('owner@demo.local');
    staffToken = await login('staff@demo.local');
  });

  afterAll(async () => {
    await app?.close();
  });

  // --- T1/T2: регистрация ---
  const phoneA = randomPhone();
  const emailA = uniqueEmail();
  let courierA: RegisterBody['data'];

  it('T1: register — без оферты 422; дубликат email/телефона 409', async () => {
    const noAgreement = await http()
      .post(`${API}/courier/register`)
      .set('X-Tenant-Slug', SLUG)
      .send({ email: uniqueEmail(), password: PASSWORD, name: 'Без оферты', phone: randomPhone() })
      .expect(422);
    expect((noAgreement.body as ErrorBody).error.code).toBeTruthy();

    const wrongVersion = await register({ email: uniqueEmail(), phone: randomPhone(), agreementVersion: 'v2' }).expect(422);
    expect((wrongVersion.body as ErrorBody).error.code).toBeTruthy();

    // Первая регистрация курьера A (используется дальше).
    const ok = await register({ email: emailA, phone: phoneA }).expect(201);
    courierA = (ok.body as RegisterBody).data;
    expect(courierA.user.role).toBe('COURIER');

    // Дубликат email → 409.
    await register({ email: emailA, phone: randomPhone() }).expect(409);
    // Дубликат телефона (другой email) → 409.
    await register({ email: uniqueEmail(), phone: phoneA }).expect(409);
  });

  it('T2: регистрация → PENDING; видна в ?approval=PENDING; профиль без токена 401', async () => {
    expect(courierA.courier.approval).toBe('PENDING');
    expect(courierA.courier.workReady).toBe(false);
    expect(courierA.courier.transportType).toBe('FOOT');
    expect(courierA.courier.agreementVersion).toBe('v1');
    expect(courierA.courier.agreedAt).toBeTruthy();
    expect(courierA.courier.userId).toBe(courierA.user.id);

    const list = await http()
      .get(`${API}/tenant/couriers?approval=PENDING`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(200);
    const items = (list.body as ListItemBody).data;
    const found = items.find((c) => c.userId === courierA.user.id);
    expect(found).toBeTruthy();
    expect(found!.approval).toBe('PENDING');
    // У всех элементов списка теперь есть K1-поля.
    for (const c of items) {
      expect('approval' in c).toBe(true);
      expect('workReady' in c).toBe(true);
    }

    await http().get(`${API}/courier/profile`).set('X-Tenant-Slug', SLUG).expect(401);
  });

  // --- T3: approve ---
  it('T3: approve → APPROVED; повторный approve → 409; STAFF → 403', async () => {
    const courierId = courierA.courier.id;

    // STAFF не может одобрять (роль метода OWNER/MANAGER).
    await http()
      .post(`${API}/tenant/couriers/${courierId}/approve`)
      .set('Authorization', `Bearer ${staffToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({})
      .expect(403);

    const approved = await http()
      .post(`${API}/tenant/couriers/${courierId}/approve`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({})
      .expect(201);
    expect((approved.body as ListItemBody).data.approval).toBe('APPROVED');
    expect((approved.body as ListItemBody).data.approvedAt).toBeTruthy();

    // Повторный approve → 409.
    const repeat = await http()
      .post(`${API}/tenant/couriers/${courierId}/approve`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({})
      .expect(409);
    expect((repeat.body as ErrorBody).error.code).toBe('CONFLICT');

    // Профиль курьера A видит допуск.
    const profile = await http()
      .get(`${API}/courier/profile`)
      .set('Authorization', `Bearer ${courierA.accessToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(200);
    const p = (profile.body as { data: CourierProfile }).data;
    expect(p.approval).toBe('APPROVED');
    expect(p.approvedAt).toBeTruthy();
    expect(p.stats.assignedTotal).toBe(0);
    expect(p.stats.activeDeliveryId).toBeNull();
  });

  // --- T4: reject ---
  it('T4: reject с причиной → REJECTED; без причины 422; повторный 409', async () => {
    const phone = randomPhone();
    const reg = await register({ email: uniqueEmail(), phone }).expect(201);
    const b = (reg.body as RegisterBody).data;

    // reject без причины → 422.
    await http()
      .post(`${API}/tenant/couriers/${b.courier.id}/reject`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({})
      .expect(422);

    const rejected = await http()
      .post(`${API}/tenant/couriers/${b.courier.id}/reject`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({ reason: 'Тест K1: нет документов' })
      .expect(201);
    const item = (rejected.body as ListItemBody).data;
    expect(item.approval).toBe('REJECTED');
    expect(item.blockedReason).toBe('Тест K1: нет документов');

    // Повторный reject → 409.
    await http()
      .post(`${API}/tenant/couriers/${b.courier.id}/reject`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({ reason: 'Ещё раз' })
      .expect(409);

    // Отклонённый курьер не может включить готовность → 403.
    const ready = await http()
      .post(`${API}/courier/ready`)
      .set('Authorization', `Bearer ${b.accessToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({ ready: true })
      .expect(403);
    expect((ready.body as ErrorBody).error.code).toBe('COURIER_NOT_APPROVED');
  });

  // --- T5: block/unblock ---
  it('T5: block → BLOCKED + санкция; ready 403; unblock → APPROVED + санкция закрыта', async () => {
    const phone = randomPhone();
    const reg = await register({ email: uniqueEmail(), phone }).expect(201);
    const c = (reg.body as RegisterBody).data;
    const courierId = c.courier.id;

    // MANAGER не может блокировать (только OWNER) — staff это STAFF, тоже 403.
    await http()
      .post(`${API}/tenant/couriers/${courierId}/block`)
      .set('Authorization', `Bearer ${staffToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({ reason: 'Не та роль' })
      .expect(403);

    const blocked = await http()
      .post(`${API}/tenant/couriers/${courierId}/block`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({ reason: 'Тест K1: нарушение' })
      .expect(201);
    expect((blocked.body as ListItemBody).data.approval).toBe('BLOCKED');

    // Журнал санкций: открытая запись MANUAL_BLOCK.
    const sanctions = await withTenantTx(tenantId, (tx) =>
      tx.select().from(courierSanctions).where(eq(courierSanctions.courierId, courierId)),
    );
    expect(sanctions.length).toBe(1);
    expect(sanctions[0]!.code).toBe('MANUAL_BLOCK');
    expect(sanctions[0]!.reason).toBe('Тест K1: нарушение');
    expect(sanctions[0]!.resolvedAt).toBeNull();

    // Профиль заблокированного курьера.
    const profile = await http()
      .get(`${API}/courier/profile`)
      .set('Authorization', `Bearer ${c.accessToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(200);
    const p = (profile.body as { data: CourierProfile }).data;
    expect(p.approval).toBe('BLOCKED');
    expect(p.blockedReason).toBe('Тест K1: нарушение');

    // Готовность заблокированного → 403.
    await http()
      .post(`${API}/courier/ready`)
      .set('Authorization', `Bearer ${c.accessToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({ ready: true })
      .expect(403);

    // Unblock: APPROVED + причина сброшена + санкция закрыта.
    const unblocked = await http()
      .post(`${API}/tenant/couriers/${courierId}/unblock`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({})
      .expect(201);
    expect((unblocked.body as ListItemBody).data.approval).toBe('APPROVED');
    expect((unblocked.body as ListItemBody).data.blockedReason).toBeNull();

    const closed = await withTenantTx(tenantId, (tx) =>
      tx.select().from(courierSanctions).where(eq(courierSanctions.courierId, courierId)),
    );
    expect(closed[0]!.resolvedAt).toBeTruthy();
    expect(closed[0]!.resolvedBy).toBe(ownerUserId);

    // Повторный unblock → 409; unblock не-заблокированного (курьер A) → 409.
    await http()
      .post(`${API}/tenant/couriers/${courierId}/unblock`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({})
      .expect(409);
    await http()
      .post(`${API}/tenant/couriers/${courierA.courier.id}/unblock`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({})
      .expect(409);
  });

  // --- T6: рабочая зона ---
  it('T6: PUT zone валидный полигон → 200; вне зоны/самопересечение → 422', async () => {
    // Вне зоны доставки → 422 WORK_ZONE_INVALID.
    const outside = await http()
      .put(`${API}/courier/zone`)
      .set('Authorization', `Bearer ${courierA.accessToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({ zone: square(37.9, 56.1, 0.02) })
      .expect(422);
    const outsideErr = (outside.body as ErrorBody).error;
    expect(outsideErr.code).toBe('WORK_ZONE_INVALID');
    expect((outsideErr.details as { code: string }).code).toBe('ZONE_NO_DELIVERY_INTERSECTION');

    // Самопересечение («бантик») → 422.
    const bowtie = await http()
      .put(`${API}/courier/zone`)
      .set('Authorization', `Bearer ${courierA.accessToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({ zone: { type: 'Polygon', coordinates: [[[0, 0], [1, 1], [1, 0], [0, 1], [0, 0]]] } })
      .expect(422);
    expect(((bowtie.body as ErrorBody).error.details as { code: string }).code).toBe('ZONE_SELF_INTERSECTS');

    // Валидный полигон внутри демо-зоны → 200.
    const saved = await http()
      .put(`${API}/courier/zone`)
      .set('Authorization', `Bearer ${courierA.accessToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({ zone: VALID_ZONE })
      .expect(200);
    const savedData = (saved.body as { data: { workZone: unknown; zoneUpdatedAt: string } }).data;
    expect(savedData.workZone).toEqual(VALID_ZONE);
    expect(savedData.zoneUpdatedAt).toBeTruthy();

    // Профиль отдаёт зону.
    const profile = await http()
      .get(`${API}/courier/profile`)
      .set('Authorization', `Bearer ${courierA.accessToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(200);
    const p = (profile.body as { data: CourierProfile }).data;
    expect(p.workZone).toEqual(VALID_ZONE);
    expect(p.zoneUpdatedAt).toBeTruthy();
  });

  // --- T7: готовность ---
  it('T7: ready — без зоны 422 WORK_ZONE_REQUIRED; с зоной true/false', async () => {
    // Фильтр ?approval=APPROVED виден владельцу (sanity).
    const approvedList = await http()
      .get(`${API}/tenant/couriers?approval=APPROVED`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(200);
    const approvedItems = (approvedList.body as ListItemBody).data;
    expect(approvedItems.some((c) => c.userId === courierA.user.id)).toBe(true);

    // Свежий APPROVED-курьер без зоны: ready=true → 422 WORK_ZONE_REQUIRED.
    const phone = randomPhone();
    const reg = await register({ email: uniqueEmail(), phone }).expect(201);
    const d = (reg.body as RegisterBody).data;
    await http()
      .post(`${API}/tenant/couriers/${d.courier.id}/approve`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({})
      .expect(201);
    const required = await http()
      .post(`${API}/courier/ready`)
      .set('Authorization', `Bearer ${d.accessToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({ ready: true })
      .expect(422);
    expect((required.body as ErrorBody).error.code).toBe('WORK_ZONE_REQUIRED');

    // Курьер A с зоной: ready=true → true; ready=false → false.
    const on = await http()
      .post(`${API}/courier/ready`)
      .set('Authorization', `Bearer ${courierA.accessToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({ ready: true })
      .expect(201);
    expect((on.body as { data: { workReady: boolean } }).data.workReady).toBe(true);

    const off = await http()
      .post(`${API}/courier/ready`)
      .set('Authorization', `Bearer ${courierA.accessToken}`)
      .set('X-Tenant-Slug', SLUG)
      .send({ ready: false })
      .expect(201);
    expect((off.body as { data: { workReady: boolean } }).data.workReady).toBe(false);
  });
});