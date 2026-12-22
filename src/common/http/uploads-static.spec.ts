/**
 * Юнит: mountUploadsStatic — CORP cross-origin для кросс-origin изображений
 * при включённом helmet (по умолчанию CORP: same-origin). Регрессия: без
 * переопределения CORP на 404 браузер блокирует отсутствующий файл как
 * ERR_BLOCKED_BY_RESPONSE.NotSameOrigin (вместо обычного onerror картинки).
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import helmet from 'helmet';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mountUploadsStatic } from './uploads-static';

describe('mountUploadsStatic (CORP: cross-origin)', () => {
  let uploadDir: string;
  let app: express.Express;

  beforeAll(async () => {
    uploadDir = await mkdtemp(path.join(tmpdir(), 'uploads-static-'));
    await writeFile(path.join(uploadDir, 'pixel.png'), Buffer.from('png'));
    app = express();
    app.use(helmet());
    mountUploadsStatic(app, uploadDir);
  });

  afterAll(async () => {
    await rm(uploadDir, { recursive: true, force: true });
  });

  it('200 на существующий файл → CORP cross-origin', async () => {
    const res = await request(app).get('/uploads/pixel.png').expect(200);
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
    // Убеждаемся, что helmet не оставил свой default same-origin на 200/404.
    expect(res.headers['cross-origin-resource-policy']).not.toBe('same-origin');
  });

  it('404 на отсутствующий файл → CORP cross-origin (не блокируется COEP)', async () => {
    const res = await request(app).get('/uploads/missing.png').expect(404);
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
  });

  it('404 при дальнейшем fallthrough → CORP сохраняется', async () => {
    app.use('/uploads', (_req, res) => res.status(404).send('not found'));
    const res = await request(app).get('/uploads/tenant-1/menu/absent.png').expect(404);
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
  });
});
