/**
 * Юнит: AvatarUploadService (O1) — хранение аватаров в реальном fs
 * (временный каталог, конфигурация замокана):
 *  - валидный png → файл UPLOAD_DIR/avatars/<userId>.png, URL /uploads/avatars/...;
 *  - перезагрузка другим расширением → старый файл удаляется;
 *  - перезагрузка тем же расширением → файл просто перезаписан;
 *  - API_PUBLIC_URL задан → абсолютный URL;
 *  - невалидный файл (нет/формат) → ошибка валидации, файл НЕ пишется.
 */
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const configMock = vi.hoisted(() => ({ uploadDir: '', apiBase: '' }));

vi.mock('../../config/configuration', () => ({
  configuration: () => ({ UPLOAD_DIR: configMock.uploadDir, API_PUBLIC_URL: configMock.apiBase }),
  resetConfiguration: () => {},
}));

import { AvatarUploadService } from './avatar-upload.service';
import { ErrorCode } from '../../common/errors/app-error';

const TINY_PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
const TINY_JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xdb]), Buffer.alloc(8)]);

function pngFile(): { buffer: Buffer; mimetype: string; size: number } {
  return { buffer: TINY_PNG, mimetype: 'image/png', size: TINY_PNG.length };
}
function jpegFile(): { buffer: Buffer; mimetype: string; size: number } {
  return { buffer: TINY_JPEG, mimetype: 'image/jpeg', size: TINY_JPEG.length };
}

const USER_ID = '550e8400-e29b-41d4-a716-0000000000aa';

describe('AvatarUploadService (O1)', () => {
  let dir: string;
  let service: AvatarUploadService;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'avatar-upload-unit-'));
    configMock.uploadDir = dir;
    configMock.apiBase = '';
    service = new AvatarUploadService();
  });

  async function avatarsDir(): Promise<string[]> {
    try {
      return await readdir(path.join(dir, 'avatars'));
    } catch {
      return [];
    }
  }

  it('png → файл avatars/<userId>.png, относительный URL', async () => {
    const url = await service.saveAvatar(USER_ID, pngFile());
    expect(url).toBe(`/uploads/avatars/${USER_ID}.png`);
    expect(await avatarsDir()).toEqual([`${USER_ID}.png`]);
  });

  it('перезагрузка jpeg после png → новый файл, старый удалён', async () => {
    await service.saveAvatar(USER_ID, pngFile());
    const url = await service.saveAvatar(USER_ID, jpegFile(), `/uploads/avatars/${USER_ID}.png`);
    expect(url).toBe(`/uploads/avatars/${USER_ID}.jpg`);
    expect(await avatarsDir()).toEqual([`${USER_ID}.jpg`]);
  });

  it('API_PUBLIC_URL задан → абсолютный URL', async () => {
    configMock.apiBase = 'http://api.test/';
    const url = await service.saveAvatar(USER_ID, pngFile());
    expect(url).toBe(`http://api.test/uploads/avatars/${USER_ID}.png`);
  });

  it('нет файла → VALIDATION_ERROR, каталог avatars пуст', async () => {
    await expect(service.saveAvatar(USER_ID, undefined)).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    expect(await avatarsDir()).toEqual([]);
  });

  it('подделка формата (PNG-байты как jpeg) → FILE_TYPE_INVALID, файл не пишется', async () => {
    const fake = { buffer: TINY_PNG, mimetype: 'image/jpeg', size: TINY_PNG.length };
    await expect(service.saveAvatar(USER_ID, fake)).rejects.toMatchObject({ code: ErrorCode.FILE_TYPE_INVALID });
    expect(await avatarsDir()).toEqual([]);
  });

  it('previousUrl с чужим именем не ломает перезагрузку (best-effort unlink)', async () => {
    await writeFile(path.join(dir, 'avatars', 'stale.jpg'), 'x').catch(async () => {
      // каталога может ещё не быть — создаём явно
      const { mkdir } = await import('node:fs/promises');
      await mkdir(path.join(dir, 'avatars'), { recursive: true });
      await writeFile(path.join(dir, 'avatars', 'stale.jpg'), 'x');
    });
    const url = await service.saveAvatar(USER_ID, pngFile(), '/uploads/avatars/stale.jpg');
    expect(url).toBe(`/uploads/avatars/${USER_ID}.png`);
    expect(await avatarsDir()).toEqual([`${USER_ID}.png`]);
  });
});
