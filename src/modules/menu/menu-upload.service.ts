import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { configuration } from '../../config/configuration';

/** Минимальный срез multer-файла (memoryStorage) — без связи с @types/multer. */
export interface MulterFile {
  buffer: Buffer;
  mimetype: string;
  size: number;
}

/** Лимит 5 МБ — совпадает с multer limits в контроллере. */
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

/** Whitelist форматов: mimetype → расширение файла. */
const ALLOWED_TYPES: ReadonlyMap<string, string> = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
]);

/**
 * Сохранение фото меню: memoryStorage multer → диск UPLOAD_DIR/<tenantId>/<uuid>.<ext>.
 * Имя файла — только uuid (имя пользователя не используется). Без native-модулей
 * (sharp запрещён): исходный буфер пишется как есть.
 */
@Injectable()
export class MenuUploadService {
  async saveUpload(tenantId: string, file: MulterFile | undefined): Promise<string> {
    if (!file) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Файл не передан (multipart-поле "file")');
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      throw new AppError(ErrorCode.FILE_TOO_LARGE, 'Файл больше 5 МБ');
    }
    const ext = ALLOWED_TYPES.get(file.mimetype);
    if (!ext) {
      throw new AppError(ErrorCode.FILE_TYPE_INVALID, 'Допустимые форматы фото: JPEG, PNG, WebP');
    }

    const dir = path.resolve(configuration().UPLOAD_DIR, tenantId);
    await mkdir(dir, { recursive: true });
    const filename = `${randomUUID()}.${ext}`;
    await writeFile(path.join(dir, filename), file.buffer);

    // Абсолютный URL: API_PUBLIC_URL (пустая строка → относительный путь).
    const base = configuration().API_PUBLIC_URL.replace(/\/+$/, '');
    return base ? `${base}/uploads/${tenantId}/${filename}` : `/uploads/${tenantId}/${filename}`;
  }
}