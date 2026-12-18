/**
 * E2E: R1.4b — избранное и адреса клиента (tenant-scoped, только своя карточка).
 * Требует инфраструктуры: docker compose up -d postgres redis. Данные: seed.
 *
 * T1 — register → favorite add (дубль идемпотентен) → list → remove;
 * T2 — адреса CRUD, лимит 10 → 422, чужой пользователь не видит адреса;
 * T3 — staff (не CUSTOMER) → 403;顾客 без карточки → 404.
 */
import { randomInt, randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const PASSWORD = 'ChangeMe123!';

let app: INestApplication;

function http(): request.Agent {
  return request(app.getHttpServer());
}

function auth(token: string) {
  return { Authorization: `Bearer ${token}`, 'X-Tenant-Slug': SLUG };
}

function uniqueEmail(prefix: string): string {
  return `${prefix}-${randomUUID().replace(/-/g, '')}@example.com`;
}

function randomPhone(): string {
  let digits = '';
  for (let i = 0; i < 10; i++) digits += String(randomInt(0, 10));
  return `+7${digits}`;
}

async function registerClient(prefix: string): Promise<{ token: string; email: string; phone: string }> {
  const email = uniqueEmail(prefix);
  const phone = randomPhone();
  const res = await http()
    .post(`${API}/auth/customer-register?tenant=${SLUG}`)
    .send({ name: `${prefix} Клиент`, email, phone, password: PASSWORD })
    .expect(201);
  return { token: (res.body as { data: { accessToken: string } }).data.accessToken, email, phone };
}

async function firstProductId(): Promise<string> {
  const menu = await http().get(`${API}/menu`).set('X-Tenant-Slug', SLUG).expect(200);
  return (menu.body as { data: Array<{ products: Array<{ id: string }> }> }).data[0]!.products[0]!.id;
}

describe('R1.4b: избранное и адреса (e2e)', () => {
  beforeAll(async () => {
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

  it('T1: favorite add/duplicate/list/remove', async () => {
    const client = await registerClient('fav');
    const productId = await firstProductId();

    const add = await http().post(`${API}/client/favorites`).set(auth(client.token)).send({ productId }).expect(201);
    expect((add.body as { data: { added: boolean } }).data.added).toBe(true);
    const duplicate = await http().post(`${API}/client/favorites`).set(auth(client.token)).send({ productId }).expect(201);
    expect((duplicate.body as { data: { added: boolean } }).data.added).toBe(false);

    const list = await http().get(`${API}/client/favorites`).set(auth(client.token)).expect(200);
    const items = (list.body as { data: Array<{ productId: string; name: string; basePrice: string }> }).data;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ productId });
    expect(items[0]!.basePrice).toMatch(/^\d+\.\d{2}$/);

    await http().delete(`${API}/client/favorites/${productId}`).set(auth(client.token)).expect(200);
    const empty = await http().get(`${API}/client/favorites`).set(auth(client.token)).expect(200);
    expect((empty.body as { data: unknown[] }).data).toHaveLength(0);
  });

  it('T2: адреса CRUD, лимит 10, чужая карточка не видна', async () => {
    const client = await registerClient('addr');
    const other = await registerClient('addr-other');

    const created = await http()
      .post(`${API}/client/addresses`)
      .set(auth(client.token))
      .send({ label: 'Дом', text: 'ул. Ленина, 10', lat: 55.75, lon: 37.55 })
      .expect(201);
    const address = (created.body as { data: { id: string; label: string; lat: number } }).data;
    expect(address.label).toBe('Дом');
    expect(address.lat).toBe(55.75);

    const list = await http().get(`${API}/client/addresses`).set(auth(client.token)).expect(200);
    expect((list.body as { data: Array<{ id: string }> }).data.map((a) => a.id)).toContain(address.id);

    await http()
      .patch(`${API}/client/addresses/${address.id}`)
      .set(auth(client.token))
      .send({ label: 'Работа', text: 'пр. Победы, 3' })
      .expect(200);
    await http().delete(`${API}/client/addresses/${address.id}`).set(auth(client.token)).expect(200);

    for (let i = 0; i < 10; i++) {
      await http()
        .post(`${API}/client/addresses`)
        .set(auth(client.token))
        .send({ label: `A${i}`, text: `street ${i}` })
        .expect(201);
    }
    await http()
      .post(`${API}/client/addresses`)
      .set(auth(client.token))
      .send({ label: 'over', text: 'street over' })
      .expect(422);

    const otherList = await http().get(`${API}/client/addresses`).set(auth(other.token)).expect(200);
    expect((otherList.body as { data: unknown[] }).data).toHaveLength(0);
  });

  it('T3: не-CUSTOMER → 403; favorite несуществующего товара → 422', async () => {
    const ownerLogin = await http().post(`${API}/auth/login`).send({ email: 'owner@demo.local', password: PASSWORD }).expect(201);
    const ownerToken = (ownerLogin.body as { data: { accessToken: string } }).data.accessToken;
    await http().get(`${API}/client/favorites`).set(auth(ownerToken)).expect(403);
    await http().get(`${API}/client/addresses`).set(auth(ownerToken)).expect(403);

    const client = await registerClient('fav-bad');
    await http()
      .post(`${API}/client/favorites`)
      .set(auth(client.token))
      .send({ productId: '00000000-0000-0000-0000-000000000000' })
      .expect(422);
  });
});
