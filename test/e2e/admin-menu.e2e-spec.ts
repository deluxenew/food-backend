/**
 * E2E: админ-CRUD меню (категории, товары, модификаторы/опции, загрузка фото).
 * Требует инфраструктуры: docker compose up -d postgres redis.
 * Данные: seed (demo-shaurma, costroma-grill, ChangeMe123!).
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { resetConfiguration } from '../../src/config/configuration';
import { pool } from '../../src/database/connection';

const API = '/api/v1';
const PASSWORD = 'ChangeMe123!';

let app: INestApplication;
let uploadDir: string;
let runStartedAt: Date;

beforeAll(async () => {
  // uploads e2e — во временный каталог, не в ./uploads репозитория.
  uploadDir = await mkdtemp(path.join(tmpdir(), 'menu-uploads-e2e-'));
  process.env.UPLOAD_DIR = uploadDir;
  resetConfiguration();
  // Время отсчёта — по часам БД: записи files, созданные за этот прогон,
  // жёстко удаляются в afterAll (иначе накапливаются в dev-БД между прогонами).
  runStartedAt = (await pool.query('SELECT now() AS started_at')).rows[0]!.started_at;

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  // Зеркалим bootstrap из main.ts (префикс, версионирование, rawBody).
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
});

afterAll(async () => {
  // Best-effort зачистка e2e-сущностей: если тест упал на середине цепочки,
  // строки с slug 'e2e-*' оседают в demo-shaurma и ломают другие спеки
  // (пустая категория с sort_order=0 становится data[0] публичного меню).
  if (app) {
    try {
      const token = await login('owner@demo.local');
      const auth = (agent: request.Agent) =>
        agent.set('X-Tenant-Slug', 'demo-shaurma').set('Authorization', `Bearer ${token}`);
      const server = app.getHttpServer();

      const prods = await auth(request(server)).get(`${API}/admin/menu/products`).expect(200);
      for (const p of (prods.body as { data: Array<{ id: string; slug: string }> }).data) {
        if (p.slug.startsWith('e2e-')) {
          await auth(request(server)).delete(`${API}/admin/menu/products/${p.id}`);
        }
      }
      const cats = await auth(request(server)).get(`${API}/admin/menu/categories`).expect(200);
      for (const c of (cats.body as { data: Array<{ id: string; slug: string }> }).data) {
        if (c.slug.startsWith('e2e-')) {
          await auth(request(server)).delete(`${API}/admin/menu/categories/${c.id}`);
        }
      }
    } catch {
      // очистка best-effort — не роняем прогон из-за неё
    }
  }
  // Жёсткое удаление записей files, созданных за этот прогон (загрузки из
  // фото-тестов) — иначе записи накапливаются в demo-shaurma между прогонами.
  try {
    await pool.query('DELETE FROM tenant_demo_shaurma.files WHERE created_at >= $1', [runStartedAt]);
  } catch {
    // best-effort — не роняем прогон из-за неё
  }
  await app?.close();
  await rm(uploadDir, { recursive: true, force: true }).catch(() => undefined);
});

function http(): request.Agent {
  return request(app.getHttpServer());
}

async function login(email: string): Promise<string> {
  const res = await http().post(`${API}/auth/login`).send({ email, password: PASSWORD }).expect(201);
  return (res.body as { data: { accessToken: string } }).data.accessToken;
}

function demoAdmin(): {
  get(url: string): request.Test;
  post(url: string): request.Test;
  patch(url: string): request.Test;
  delete(url: string): request.Test;
} {
  const agent = request(app.getHttpServer());
  const withTenant = (t: request.Test): request.Test => t.set('X-Tenant-Slug', 'demo-shaurma');
  return {
    get: (url) => withTenant(agent.get(url)),
    post: (url) => withTenant(agent.post(url)),
    patch: (url) => withTenant(agent.patch(url)),
    delete: (url) => withTenant(agent.delete(url)),
  };
}

/** 1×1 пиксель PNG (валидный заголовок, файл крошечный). */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe('админ-меню (e2e)', () => {
  let ownerToken: string;
  let categoryId: string;
  let productId: string;
  let categoryId2: string;

  it('RBAC: STAFF и COURIER не могут управлять меню → 403', async () => {
    for (const email of ['staff@demo.local', 'courier@demo.local']) {
      const token = await login(email);
      const res = await demoAdmin()
        .post(`${API}/admin/menu/categories`)
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'e2e-запрещено', slug: `e2e-deny-${randomUUID().slice(0, 8)}` });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
  });

  it('владелец создаёт категорию → 201 (сырая строка)', async () => {
    ownerToken = await login('owner@demo.local');
    const catRes = await demoAdmin()
      .post(`${API}/admin/menu/categories`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Е2E-Категория', slug: `e2e-cat-${randomUUID().slice(0, 8)}`, sortOrder: 999 })
      .expect(201);
    const cat = (catRes.body as { data: { id: string; name: string } }).data;
    expect(cat.id).toBeTruthy();
    expect(cat.name).toBe('Е2E-Категория');
    categoryId = cat.id;
  });

  it('владелец создаёт товар 250.00 ₽ → 201, priceKopecks=25000', async () => {
    const res = await demoAdmin()
      .post(`${API}/admin/menu/products`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        categoryId,
        name: 'Е2E-Шаурма',
        slug: `e2e-sha-${randomUUID().slice(0, 8)}`,
        priceKopecks: 25000,
      })
      .expect(201);
    const product = (res.body as { data: { id: string; priceKopecks: number } }).data;
    expect(product.id).toBeTruthy();
    expect(product.priceKopecks).toBe(25000);
    productId = product.id;
  });

  it('товар виден в публичном меню как «250.00» (строка, не копейки)', async () => {
    const res = await http().get(`${API}/menu`).set('X-Tenant-Slug', 'demo-shaurma').expect(200);
    const cats = (res.body as { data: Array<{ id: string; products: Array<{ id: string; price: string }> }> }).data;
    const product = cats.flatMap((c) => c.products).find((p) => p.id === productId);
    expect(product).toBeDefined();
    expect(product!.price).toBe('250.00');
  });

  it('дубль slug категории → 409 CONFLICT с details.slug', async () => {
    const slug = `e2e-dup-${randomUUID().slice(0, 8)}`;
    const first = await demoAdmin()
      .post(`${API}/admin/menu/categories`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Дубль', slug })
      .expect(201);
    const firstId = (first.body as { data: { id: string } }).data.id;

    const dupRes = await demoAdmin()
      .post(`${API}/admin/menu/categories`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Дубль 2', slug });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error.code).toBe('CONFLICT');
    expect(dupRes.body.error.details.slug).toBe(slug);

    await demoAdmin()
      .delete(`${API}/admin/menu/categories/${firstId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
  });

  it('дубль slug товара → 409 CONFLICT', async () => {
    const dup = await demoAdmin()
      .post(`${API}/admin/menu/products`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        categoryId,
        name: 'Дубль товара',
        slug: `e2e-sha-${randomUUID().slice(0, 8)}`,
        priceKopecks: 10000,
      })
      .expect(201);
    const slug = (dup.body as { data: { slug: string } }).data.slug;
    const dupId = (dup.body as { data: { id: string } }).data.id;

    const res = await demoAdmin()
      .post(`${API}/admin/menu/products`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        categoryId,
        name: 'Дубль товара 2',
        slug,
        priceKopecks: 10000,
      });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');

    await demoAdmin()
      .delete(`${API}/admin/menu/products/${dupId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
  });

  it('битое тело (отрицательная цена, slug с пробелом) → 422', async () => {
    const res = await demoAdmin()
      .post(`${API}/admin/menu/products`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ categoryId, name: 'Битое', slug: 'bad slug!', priceKopecks: -5 });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('товар в несуществующей категории → 422', async () => {
    const res = await demoAdmin()
      .post(`${API}/admin/menu/products`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ categoryId: randomUUID(), name: 'Сирота', slug: `e2e-orphan-${randomUUID().slice(0, 8)}`, priceKopecks: 100 });
    expect(res.status).toBe(422);
  });

  it('oldPrice ≤ price → 422', async () => {
    const res = await demoAdmin()
      .post(`${API}/admin/menu/products`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        categoryId,
        name: 'Акция без смысла',
        slug: `e2e-old-${randomUUID().slice(0, 8)}`,
        priceKopecks: 50000,
        oldPriceKopecks: 50000,
      });
    expect(res.status).toBe(422);
  });

  it('GET /admin/menu/products/:id → сырая строка + modifiers[] с options[]', async () => {
    // Модификатор «Допры» (maxSelect=1) + две опции, одна дефолтная.
    const modRes = await demoAdmin()
      .post(`${API}/admin/menu/products/${productId}/modifiers`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Допры', maxSelect: 1, isRequired: false })
      .expect(201);
    // B1: агрегат модификатора; у нового групп опций нет.
    const modAgg = (modRes.body as { data: { id: string; options: unknown[] } }).data;
    expect(modAgg.options).toEqual([]);
    const modifierId = modAgg.id;

    const opt1 = await demoAdmin()
      .post(`${API}/admin/menu/modifiers/${modifierId}/options`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Сыр', priceDeltaKopecks: 5000, isDefault: true })
      .expect(201);
    // B1: ответ опции — агрегат модификатора с options[].
    expect((opt1.body as { data: { options: unknown[] } }).data.options).toHaveLength(1);

    await demoAdmin()
      .post(`${API}/admin/menu/modifiers/${modifierId}/options`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Бекон', priceDeltaKopecks: 7500, isDefault: false })
      .expect(201);

    const res = await demoAdmin()
      .get(`${API}/admin/menu/products/${productId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    const product = (res.body as {
      data: {
        priceKopecks: number;
        modifiers: Array<{ id: string; options: Array<{ id: string; name: string; priceDeltaKopecks: number }> }>;
      };
    }).data;
    expect(product.priceKopecks).toBe(25000);
    expect(product.modifiers).toHaveLength(1);
    expect(product.modifiers[0]!.options).toHaveLength(2);

    // Дефолтных опций не может быть больше maxSelect=1 → 422.
    const tooMany = await demoAdmin()
      .post(`${API}/admin/menu/modifiers/${modifierId}/options`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Ещё дефолт', isDefault: true });
    expect(tooMany.status).toBe(422);

    // PATCH опции (цена): ответ — агрегат с обновлённой опцией (B1).
    const bekonId = product.modifiers[0]!.options.find((o) => o.name === 'Бекон')!.id;
    const patched = await demoAdmin()
      .patch(`${API}/admin/menu/modifiers/${modifierId}/options/${bekonId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ priceDeltaKopecks: 8000 })
      .expect(200);
    const patchedAgg = (patched.body as { data: { options: Array<{ id: string; priceDeltaKopecks: number }> } }).data;
    expect(patchedAgg.options).toHaveLength(2);
    expect(patchedAgg.options.find((o) => o.id === bekonId)!.priceDeltaKopecks).toBe(8000);

    // PATCH модификатора: ответ — агрегат С опциями, не голая строка (B1).
    const modPatched = await demoAdmin()
      .patch(`${API}/admin/menu/modifiers/${modifierId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Допры+', maxSelect: 1 })
      .expect(200);
    const modPatchedAgg = (modPatched.body as { data: { name: string; options: unknown[] } }).data;
    expect(modPatchedAgg.name).toBe('Допры+');
    expect(modPatchedAgg.options).toHaveLength(2);

    // hard-delete модификатора (опции уходят CASCADE).
    await demoAdmin()
      .delete(`${API}/admin/menu/modifiers/${modifierId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
  });

  it('B2: PATCH maxSelect ниже числа дефолтных опций → 422 с details', async () => {
    // Группа с maxSelect=2 и двумя дефолтами.
    const modRes = await demoAdmin()
      .post(`${API}/admin/menu/products/${productId}/modifiers`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Соус-инвариант', maxSelect: 2 })
      .expect(201);
    const modifierId = (modRes.body as { data: { id: string } }).data.id;
    await demoAdmin()
      .post(`${API}/admin/menu/modifiers/${modifierId}/options`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Кетчуп', isDefault: true })
      .expect(201);
    await demoAdmin()
      .post(`${API}/admin/menu/modifiers/${modifierId}/options`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Горчица', isDefault: true })
      .expect(201);

    const res = await demoAdmin()
      .patch(`${API}/admin/menu/modifiers/${modifierId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ maxSelect: 1 });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details).toMatchObject({ modifierId, maxSelect: 1, defaults: 2 });

    // Состояние не изменилось: maxSelect остался 2, опции на месте.
    const product = await demoAdmin()
      .get(`${API}/admin/menu/products/${productId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    const group = (product.body as {
      data: { modifiers: Array<{ id: string; maxSelect: number; options: unknown[] }> };
    }).data.modifiers.find((m) => m.id === modifierId);
    expect(group!.maxSelect).toBe(2);
    expect(group!.options).toHaveLength(2);

    await demoAdmin()
      .delete(`${API}/admin/menu/modifiers/${modifierId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
  });

  it('чужой тенант не видит товар demo → 404; свой JWT + чужой slug → 403', async () => {
    // costroma product из публичного меню.
    const menuRes = await http().get(`${API}/menu`).set('X-Tenant-Slug', 'costroma-grill').expect(200);
    const foreignId = (menuRes.body as { data: Array<{ products: Array<{ id: string }> }> }).data[0]!.products[0]!.id;

    const costromaToken = await login('owner@costroma.local');

    const res = await request(app.getHttpServer())
      .get(`${API}/admin/menu/products/${productId}`)
      .set('X-Tenant-Slug', 'costroma-grill')
      .set('Authorization', `Bearer ${costromaToken}`);
    expect(res.status).toBe(404);

    const res2 = await request(app.getHttpServer())
      .patch(`${API}/admin/menu/products/${foreignId}`)
      .set('X-Tenant-Slug', 'costroma-grill')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Взлом' });
    expect(res2.status).toBe(403);
  });

  it('PATCH товара меняет цену; public-меню отражает (кэш инвалидируется)', async () => {
    const res = await demoAdmin()
      .patch(`${API}/admin/menu/products/${productId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ priceKopecks: 30000 })
      .expect(200);
    expect((res.body as { data: { priceKopecks: number } }).data.priceKopecks).toBe(30000);

    const menuRes = await http().get(`${API}/menu`).set('X-Tenant-Slug', 'demo-shaurma').expect(200);
    const cats = (menuRes.body as { data: Array<{ products: Array<{ id: string; price: string }> }> }).data;
    const product = cats.flatMap((c) => c.products).find((p) => p.id === productId);
    expect(product!.price).toBe('300.00');
  });

  it('soft-delete товара → {id, deleted:true}; из публичного меню исчезает', async () => {
    const res = await demoAdmin()
      .delete(`${API}/admin/menu/products/${productId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect((res.body as { data: { id: string; deleted: boolean } }).data).toEqual({ id: productId, deleted: true });

    const menuRes = await http().get(`${API}/menu`).set('X-Tenant-Slug', 'demo-shaurma').expect(200);
    const cats = (menuRes.body as { data: Array<{ products: Array<{ id: string }> }> }).data;
    expect(cats.flatMap((c) => c.products).some((p) => p.id === productId)).toBe(false);

    const gone = await demoAdmin()
      .get(`${API}/admin/menu/products/${productId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(gone.status).toBe(404);
  });

  it('удаление категории с живыми товарами → 409 {productsCount}', async () => {
    // Второй товар в категории, чтобы категория не была пустой.
    const prodRes = await demoAdmin()
      .post(`${API}/admin/menu/products`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ categoryId, name: 'Е2E-Напиток', slug: `e2e-drink-${randomUUID().slice(0, 8)}`, priceKopecks: 5000 })
      .expect(201);
    categoryId2 = (prodRes.body as { data: { id: string } }).data.id;

    const res = await demoAdmin()
      .delete(`${API}/admin/menu/categories/${categoryId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
    expect(res.body.error.details.productsCount).toBeGreaterThanOrEqual(1);
  });

  it('после удаления товара категория удаляется → {deleted:true}', async () => {
    await demoAdmin()
      .delete(`${API}/admin/menu/products/${categoryId2}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);

    const res = await demoAdmin()
      .delete(`${API}/admin/menu/categories/${categoryId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect((res.body as { data: { id: string; deleted: boolean } }).data).toEqual({ id: categoryId, deleted: true });
  });

  it('загрузка фото: png → 201 с записью реестра (category=menu); txt → 415; >5 МБ → 413', async () => {
    const ok = await demoAdmin()
      .post(`${API}/admin/menu/uploads`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', TINY_PNG, 'pixel.png')
      .expect(201);
    const data = (ok.body as { data: { id: string; category: string; url: string } }).data;
    expect(data.id).toBeTruthy();
    expect(data.category).toBe('menu');
    expect(data.url).toMatch(/^https?:\/\//);
    expect(data.url).toContain('/uploads/');
    // Фаза 3: ключ реестра tenant-<tid>/menu/<uuid>.png (статика /uploads/<key>).
    expect(data.url).toContain('/menu/');
    expect(data.url.endsWith('.png')).toBe(true);

    const badType = await demoAdmin()
      .post(`${API}/admin/menu/uploads`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', Buffer.from('не картинка'), 'note.txt');
    expect(badType.status).toBe(415);
    expect(badType.body.error.code).toBe('FILE_TYPE_INVALID');

    // B4: PNG-байты с заявленным mimetype image/jpeg → magic-bytes не совпадают → 415.
    const fakeJpeg = await demoAdmin()
      .post(`${API}/admin/menu/uploads`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', TINY_PNG, { filename: 'fake.jpg', contentType: 'image/jpeg' });
    expect(fakeJpeg.status).toBe(415);
    expect(fakeJpeg.body.error.code).toBe('FILE_TYPE_INVALID');

    const tooBig = await demoAdmin()
      .post(`${API}/admin/menu/uploads`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', Buffer.alloc(5 * 1024 * 1024 + 1, 1), 'big.png');
    expect(tooBig.status).toBe(413);
    expect(tooBig.body.error.code).toBe('FILE_TOO_LARGE');
  });

  it('imageId товара: фото → imageId → imageUrl; чужой uuid → 422; null очищает', async () => {
    // Самодостаточная категория: shared categoryId мягко удалён предыдущим тестом.
    const cat = await demoAdmin()
      .post(`${API}/admin/menu/categories`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Е2E-ImageId', slug: `e2e-img-${randomUUID().slice(0, 8)}` })
      .expect(201);
    const imageCategoryId = (cat.body as { data: { id: string } }).data.id;

    const up = await demoAdmin()
      .post(`${API}/admin/menu/uploads`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', TINY_PNG, 'product-photo.png')
      .expect(201);
    const file = (up.body as { data: { id: string; url: string } }).data;

    const created = await demoAdmin()
      .post(`${API}/admin/menu/products`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        categoryId: imageCategoryId,
        name: 'Товар с imageId',
        slug: `e2e-img-${randomUUID().slice(0, 8)}`,
        priceKopecks: 15000,
        imageId: file.id,
      })
      .expect(201);
    const createdData = (created.body as { data: { id: string; imageUrl: string | null } }).data;
    expect(createdData.imageUrl).toBe(file.url);

    // imageId приоритетнее imageUrl (legacy): оба переданы → побеждает imageId.
    const patched = await demoAdmin()
      .patch(`${API}/admin/menu/products/${createdData.id}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ imageUrl: 'http://legacy.test/old.png', imageId: file.id })
      .expect(200);
    expect((patched.body as { data: { imageUrl: string | null } }).data.imageUrl).toBe(file.url);

    // PATCH imageId: null → очистить картинку.
    const cleared = await demoAdmin()
      .patch(`${API}/admin/menu/products/${createdData.id}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ imageId: null })
      .expect(200);
    expect((cleared.body as { data: { imageUrl: string | null } }).data.imageUrl).toBeNull();

    // Нет такого файла (uuid валиден, строки нет) → 422 VALIDATION_ERROR {imageId}.
    const missing = await demoAdmin()
      .post(`${API}/admin/menu/products`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        categoryId: imageCategoryId,
        name: 'Товар с чужим imageId',
        slug: `e2e-img-${randomUUID().slice(0, 8)}`,
        priceKopecks: 15000,
        imageId: randomUUID(),
      });
    expect(missing.status).toBe(422);
    expect(missing.body.error.code).toBe('VALIDATION_ERROR');
    expect(missing.body.error.details.imageId).toBeTruthy();

    await demoAdmin()
      .delete(`${API}/admin/menu/products/${createdData.id}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    await demoAdmin()
      .delete(`${API}/admin/menu/categories/${imageCategoryId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
  });
});

describe('icon категорий и товаров (e2e, задача A2)', () => {
  let ownerToken: string;
  let iconCategoryId: string;
  let iconProductId: string;

  it('seed: демо-категории/товары получили demo-иконки fluent-emoji', async () => {
    const res = await http().get(`${API}/menu`).set('X-Tenant-Slug', 'demo-shaurma').expect(200);
    const cats = (res.body as { data: Array<{ slug: string; icon: string | null; products: Array<{ slug: string; icon: string | null }> }> }).data;
    const shawarma = cats.find((c) => c.slug === 'shawarma');
    expect(shawarma).toBeDefined();
    expect(shawarma!.icon).toBe('fluent-emoji:burrito');
    const cola = cats.flatMap((c) => c.products).find((p) => p.slug === 'cola-05');
    expect(cola).toBeDefined();
    expect(cola!.icon).toBe('fluent-emoji:canned-food');
  });

  it('создание категории с icon → 201; публичный /menu отражает (кэш menu:{tenantId} инвалидируется)', async () => {
    ownerToken = await login('owner@demo.local');
    // прогрев кэша: до мутации меню уже закэшировано — новый символ появляется
    // в ответе только если мутация его инвалидировала (TTL 60с не истёк).
    await http().get(`${API}/menu`).set('X-Tenant-Slug', 'demo-shaurma').expect(200);

    const res = await demoAdmin()
      .post(`${API}/admin/menu/categories`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Е2E-Иконки', slug: `e2e-icon-cat-${randomUUID().slice(0, 8)}`, icon: 'fluent-emoji:burrito' })
      .expect(201);
    const cat = (res.body as { data: { id: string; icon: string | null } }).data;
    iconCategoryId = cat.id;
    expect(cat.icon).toBe('fluent-emoji:burrito');

    const menu = await http().get(`${API}/menu`).set('X-Tenant-Slug', 'demo-shaurma').expect(200);
    const cats = (menu.body as { data: Array<{ id: string; icon: string | null }> }).data;
    expect(cats.find((c) => c.id === iconCategoryId)?.icon).toBe('fluent-emoji:burrito');
  });

  it('создание товара с icon → 201; icon в публичном /menu; битый icon → 422', async () => {
    const res = await demoAdmin()
      .post(`${API}/admin/menu/products`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        categoryId: iconCategoryId,
        name: 'Е2E-Товар-иконка',
        slug: `e2e-icon-prod-${randomUUID().slice(0, 8)}`,
        priceKopecks: 15000,
        icon: 'fluent-emoji:hot-pepper',
      })
      .expect(201);
    iconProductId = (res.body as { data: { id: string; icon: string | null } }).data.id;
    expect((res.body as { data: { icon: string | null } }).data.icon).toBe('fluent-emoji:hot-pepper');

    const menu = await http().get(`${API}/menu`).set('X-Tenant-Slug', 'demo-shaurma').expect(200);
    const cats = (menu.body as { data: Array<{ products: Array<{ id: string; icon: string | null }> }> }).data;
    expect(cats.flatMap((c) => c.products).find((p) => p.id === iconProductId)?.icon).toBe('fluent-emoji:hot-pepper');

    const bad = await demoAdmin()
      .post(`${API}/admin/menu/categories`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Е2E-битый-icon', slug: `e2e-icon-bad-${randomUUID().slice(0, 8)}`, icon: 'Bad Icon' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('PATCH icon: отсутствует — не менять; строка — установить; null — очистить', async () => {
    // Без icon — значение не меняется.
    const noIcon = await demoAdmin()
      .patch(`${API}/admin/menu/categories/${iconCategoryId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Е2E-Иконки-2' })
      .expect(200);
    expect((noIcon.body as { data: { icon: string | null } }).data.icon).toBe('fluent-emoji:burrito');

    // Строка — установить.
    const setIcon = await demoAdmin()
      .patch(`${API}/admin/menu/categories/${iconCategoryId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ icon: 'fluent-emoji:taco' })
      .expect(200);
    expect((setIcon.body as { data: { icon: string | null } }).data.icon).toBe('fluent-emoji:taco');

    // null — очистить.
    const clearIcon = await demoAdmin()
      .patch(`${API}/admin/menu/categories/${iconCategoryId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ icon: null })
      .expect(200);
    expect((clearIcon.body as { data: { icon: string | null } }).data.icon).toBeNull();

    // Публичное меню отражает очистку (кэш снова инвалидирован).
    const menu = await http().get(`${API}/menu`).set('X-Tenant-Slug', 'demo-shaurma').expect(200);
    const cats = (menu.body as { data: Array<{ id: string; icon: string | null }> }).data;
    expect(cats.find((c) => c.id === iconCategoryId)?.icon).toBeNull();

    // Очистка e2e-сущностей (товар → категория).
    await demoAdmin().delete(`${API}/admin/menu/products/${iconProductId}`).set('Authorization', `Bearer ${ownerToken}`).expect(200);
    await demoAdmin().delete(`${API}/admin/menu/categories/${iconCategoryId}`).set('Authorization', `Bearer ${ownerToken}`).expect(200);
  });

  it('menu.updated пишется в outbox после мутации icon (transactional outbox)', async () => {
    const res = await demoAdmin()
      .post(`${API}/admin/menu/categories`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Е2E-outbox-icon', slug: `e2e-icon-outbox-${randomUUID().slice(0, 8)}`, icon: 'fluent-emoji:jar' })
      .expect(201);
    const catId = (res.body as { data: { id: string } }).data.id;

    const events = await pool.query(
      "SELECT payload FROM public.outbox_events WHERE event_type = 'menu.updated' AND payload->>'id' = $1 AND payload->>'entity' = 'category' ORDER BY id DESC LIMIT 1",
      [catId],
    );
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]!.payload).toMatchObject({ entity: 'category', id: catId, action: 'created' });

    await demoAdmin().delete(`${API}/admin/menu/categories/${catId}`).set('Authorization', `Bearer ${ownerToken}`).expect(200);
  });
});