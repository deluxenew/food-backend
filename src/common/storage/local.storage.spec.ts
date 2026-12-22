/**
 * Юнит: LocalStorageProvider — реальный fs во временном каталоге.
 * Покрытие: upload (вложенные каталоги, абсолютный/относительный URL),
 * get (contentType по расширению), exists, delete (идемпотентность),
 * защита от path traversal («..» → VALIDATION_ERROR), getSignedUrl = публичный URL.
 */
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '../errors/app-error';
import { LocalStorageProvider } from './local.storage';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);

describe('LocalStorageProvider', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'local-storage-unit-'));
  });

  it('upload: пишет файл по ключу (вложенные каталоги) и возвращает публичный URL', async () => {
    const provider = new LocalStorageProvider(dir, 'http://api.local');
    const key = 'tenant-t1/menu/abc.jpg';
    const url = await provider.upload(PNG, key, 'image/jpeg');
    expect(url).toBe(`http://api.local/uploads/${key}`);
    expect(await stat(path.join(dir, key.split('/').join(path.sep)))).toBeTruthy();
    expect(await readFile(path.join(dir, 'tenant-t1', 'menu', 'abc.jpg'))).toEqual(PNG);
  });

  it('upload: пустой базовый URL → относительный путь /uploads/<key>', async () => {
    const provider = new LocalStorageProvider(dir, '');
    const url = await provider.upload(PNG, 'avatar/u1.png', 'image/png');
    expect(url).toBe('/uploads/avatar/u1.png');
  });

  it('get: буфер + contentType по расширению (неизвестное → octet-stream)', async () => {
    const provider = new LocalStorageProvider(dir, '');
    await provider.upload(PNG, 'a/b.png', 'image/png');
    await provider.upload(PNG, 'a/b.webp', 'image/webp');
    await provider.upload(PNG, 'a/b.bin', 'application/octet-stream');
    expect(await provider.get('a/b.png')).toEqual({ buffer: PNG, contentType: 'image/png' });
    expect((await provider.get('a/b.webp')).contentType).toBe('image/webp');
    expect((await provider.get('a/b.bin')).contentType).toBe('application/octet-stream');
  });

  it('exists: true после upload, false для отсутствующего ключа', async () => {
    const provider = new LocalStorageProvider(dir, '');
    expect(await provider.exists('nope.png')).toBe(false);
    await provider.upload(PNG, 'x/y.png', 'image/png');
    expect(await provider.exists('x/y.png')).toBe(true);
  });

  it('delete: удаляет файл; повторное удаление отсутствующего — не ошибка (идемпотентно)', async () => {
    const provider = new LocalStorageProvider(dir, '');
    await provider.upload(PNG, 'x/del.png', 'image/png');
    await provider.delete('x/del.png');
    expect(await provider.exists('x/del.png')).toBe(false);
    await expect(provider.delete('x/never-existed.png')).resolves.toBeUndefined();
  });

  it('path traversal: «..» в ключе запрещён (upload/get/exists/delete → VALIDATION_ERROR)', async () => {
    const provider = new LocalStorageProvider(dir, '');
    const outside = path.join(dir, '..', 'evil.png');
    await expect(provider.upload(PNG, '../evil.png', 'image/png')).rejects.toThrowError(AppError);
    await expect(provider.get('../evil.png')).rejects.toThrowError(AppError);
    await expect(provider.exists('../evil.png')).rejects.toThrowError(AppError);
    await expect(provider.delete('../evil.png')).rejects.toThrowError(AppError);
    // Файл вне каталога не создан.
    await expect(stat(outside)).rejects.toThrow();
  });

  it('getSignedUrl: локальная статика публична → тот же публичный URL', async () => {
    const provider = new LocalStorageProvider(dir, 'http://api.local');
    expect(await provider.getSignedUrl('a/b.png', 3600)).toBe('http://api.local/uploads/a/b.png');
    expect(provider.getPublicUrl('a/b.png')).toBe('http://api.local/uploads/a/b.png');
  });

  it('getPublicUrl: хвостовые слэши базового URL нормализуются', () => {
    const provider = new LocalStorageProvider(dir, 'http://api.local///');
    expect(provider.getPublicUrl('a/b.png')).toBe('http://api.local/uploads/a/b.png');
  });
});