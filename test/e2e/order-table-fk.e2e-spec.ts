/**
 * E2E: T06 — orders.table_id: FK + валидация стола в createOrder.
 * Требует инфраструктуры: docker compose up -d postgres redis. Данные: seed.
 *
 * T1 — несуществующий tableId → 422 VALIDATION_ERROR ('Стол не найден');
 * T2 — стол другого тенанта (row в схеме demo с чужим tenant_id) → 422;
 * T3 — неактивный стол (active=false) → 422 ('Стол неактивен');
 * T4 — валидный стол → заказ создан, table_label в БД = label СТОЛА из БД
 *       (клиентскому tableLabel 'Хакер' не доверяем);
 * T5 — миграция 018 идемпотентна: повторный прогон SQL не падает.
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { db } from '../../src/database/connection';

const API = '/api/v1';
const SLUG = 'demo-shaurma';
const SCHEMA = 'tenant_demo_shaurma';
const PASSWORD = 'ChangeMe123!';

let app: INestApplication;
let ownerToken: string;
const createdTableIds: string[] = [];

function http(): request.Agent {
  return request(app.getHttpServer());
}

function tenantHeader(): { 'X-Tenant-Slug': string } {
  return { 'X-Tenant-Slug': SLUG };
}

function auth(token: string) {
  return { Authorization: `Bearer ${token}`, 'X-Tenant-Slug': SLUG };
}

async function productId(): Promise<string> {
  const menu = await http().get(`${API}/menu`).set(tenantHeader()).expect(200);
  return (menu.body as { data: Array<{ products: Array<{ id: string }> }> }).data[0]!.products[0]!.id;
}

/** Стол через API (owner). Возвращает id + label из БД. */
async function createTable(label: string): Promise<{ id: string; label: string }> {
  const res = await http().post(`${API}/tenant/tables`).set(auth(ownerToken)).send({ label }).expect(201);
  const data = (res.body as { data: { id: string; label: string } }).data;
  createdTableIds.push(data.id);
  return data;
}

async function insertRawTable(id: string, tenantId: string, label: string): Promise<void> {
  await db.execute(
    sql`INSERT INTO ${sql.raw(SCHEMA)}.tables (id, tenant_id, label, qr_token)
        VALUES (${id}, ${tenantId}, ${label}, ${`e2e-chuzhoi-${randomUUID()}`})`,
  );
  createdTableIds.push(id);
}

async function tableRow(tableId: string): Promise<{ tableLabel: string | null; tableId: string | null }> {
  const rows = await db.execute(
    sql`SELECT table_label, table_id FROM ${sql.raw(SCHEMA)}.orders WHERE id = ${tableId}`,
  );
  const row = (rows as unknown as { rows: Array<{ table_label: string | null; table_id: string | null }> }).rows[0]!;
  return { tableLabel: row.table_label, tableId: row.table_id };
}

describe('T06: orders.table_id — FK и валидация стола (e2e)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    app.use(express.json({ limit: '1mb' }));
    await app.init();
    ownerToken = (await http().post(`${API}/auth/login`).send({ email: 'owner@demo.local', password: PASSWORD }).expect(201))
      .body.data.accessToken;
  });

  afterAll(async () => {
    // FK ON DELETE SET NULL: orders.table_id обнулится сам.
    for (const id of createdTableIds) {
      await db.execute(sql`DELETE FROM ${sql.raw(SCHEMA)}.tables WHERE id = ${id}`);
    }
    await app?.close();
  });

  it('T1: несуществующий tableId → 422 VALIDATION_ERROR', async () => {
    const pid = await productId();
    const res = await http()
      .post(`${API}/orders`)
      .set(tenantHeader())
      .set('Idempotency-Key', randomUUID())
      .send({
        orderType: 'DINE_IN',
        tableId: randomUUID(),
        customerName: 'Гость',
        customerPhone: '+79990000001',
        items: [{ productId: pid, quantity: 3 }],
      })
      .expect(422);
    const error = (res.body as { error: { code: string; message: string } }).error;
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.message).toBe('Стол не найден');
  });

  it('T2: стол другого тенанта → 422 (row есть, tenant_id чужой)', async () => {
    const pid = await productId();
    const chuzhoiId = randomUUID();
    await insertRawTable(chuzhoiId, randomUUID(), 'Чужой стол');
    const res = await http()
      .post(`${API}/orders`)
      .set(tenantHeader())
      .set('Idempotency-Key', randomUUID())
      .send({
        orderType: 'DINE_IN',
        tableId: chuzhoiId,
        customerName: 'Гость',
        customerPhone: '+79990000002',
        items: [{ productId: pid, quantity: 3 }],
      })
      .expect(422);
    const error = (res.body as { error: { code: string; message: string } }).error;
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.message).toBe('Стол не найден');
  });

  it('T3: неактивный стол → 422', async () => {
    const pid = await productId();
    const table = await createTable('E2E Стол-неактив');
    await db.execute(sql`UPDATE ${sql.raw(SCHEMA)}.tables SET active = false WHERE id = ${table.id}`);
    const res = await http()
      .post(`${API}/orders`)
      .set(tenantHeader())
      .set('Idempotency-Key', randomUUID())
      .send({
        orderType: 'DINE_IN',
        tableId: table.id,
        customerName: 'Гость',
        customerPhone: '+79990000003',
        items: [{ productId: pid, quantity: 3 }],
      })
      .expect(422);
    const error = (res.body as { error: { code: string; message: string } }).error;
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.message).toBe('Стол неактивен');
  });

  it('T4: валидный стол → заказ создан; tableLabel в БД = label стола (не клиентский)', async () => {
    const pid = await productId();
    const table = await createTable('E2E Стол-12');
    const res = await http()
      .post(`${API}/orders`)
      .set(tenantHeader())
      .set('Idempotency-Key', randomUUID())
      .send({
        orderType: 'DINE_IN',
        tableId: table.id,
        tableLabel: 'Хакер', // подделка — не должна попасть в БД
        customerName: 'Гость',
        customerPhone: '+79990000004',
        items: [{ productId: pid, quantity: 3 }],
      })
      .expect(201);
    const orderId = (res.body as { data: { id: string } }).data.id;
    const row = await tableRow(orderId);
    expect(row.tableId).toBe(table.id);
    expect(row.tableLabel).toBe(table.label);
    expect(row.tableLabel).not.toBe('Хакер');
  });

  it('T5: миграция 018 идемпотентна — повторный прогон SQL не падает', async () => {
    const migrationPath = path.join(__dirname, '../../src/database/migrations/tenant/018_orders_table_fk.sql');
    const content = await readFile(migrationPath, 'utf8');
    const wrapped = `BEGIN; SET LOCAL search_path TO "${SCHEMA}", public;\n${content}\nCOMMIT;`;
    await db.execute(sql.raw(wrapped));
    await db.execute(sql.raw(wrapped)); // второй прогон — FK уже есть, DO $$ пропускает
  });
});