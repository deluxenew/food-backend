/**
 * Юнит: AvatarUploadService (O1, фаза 3) — хранение аватаров через
 * StorageProvider (реальный LocalStorageProvider во временном каталоге):
 *  - валидный png → UPLOAD_DIR/avatars/<userId>.png, URL /uploads/avatars/…;
 *  - перезагрузка другим расширением → старый объект удаляется;
 *  - API_PUBLIC_URL задан → абсолютный URL (getPublicUrl провайдера);
 *  - невалидный файл (нет/подделка формата) → ошибка валидации, файл НЕ пишется;
 *  - previousUrl с чужим именем не ломает перезагрузку (best-effort delete).
 */
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalStorageProvider } from '../../common/storage/local.storage';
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

describe('AvatarUploadService (O1, StorageProvider)', () => {
  let dir: string;
  let service: AvatarUploadService;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'avatar-upload-unit-'));
    // Пустой базовый URL → относительные URL (как до выноса в провайдер).
    service = new AvatarUploadService(new LocalStorageProvider(dir, ''));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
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
    const absolute = new AvatarUploadService(new LocalStorageProvider(dir, 'http://api.test/'));
    const url = await absolute.saveAvatar(USER_ID, pngFile());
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

  it('previousUrl с чужим именем не ломает перезагрузку (best-effort delete)', async () => {
    const url = await service.saveAvatar(USER_ID, pngFile(), '/uploads/avatars/stale.jpg');
    expect(url).toBe(`/uploads/avatars/${USER_ID}.png`);
    expect(await avatarsDir()).toEqual([`${USER_ID}.png`]);
  });
});