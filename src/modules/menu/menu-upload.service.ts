import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertImageFile, type MulterFile } from '../../common/uploads/image-file';
import { configuration } from '../../config/configuration';

/**
 * Сохранение фото меню: memoryStorage multer → диск UPLOAD_DIR/<tenantId>/<uuid>.<ext>.
 * Имя файла — только uuid (имя пользователя не используется). Валидация
 * (jpeg/png/webp ≤5 МБ, magic bytes) — общий assertImageFile (src/common/uploads).
 * Без native-модулей (sharp запрещён): исходный буфер пишется как есть.
 */
@Injectable()
export class MenuUploadService {
  async saveUpload(tenantId: string, file: MulterFile | undefined): Promise<string> {
    const { file: validated, ext } = assertImageFile(file);

    const dir = path.resolve(configuration().UPLOAD_DIR, tenantId);
    await mkdir(dir, { recursive: true });
    const filename = `${randomUUID()}.${ext}`;
    await writeFile(path.join(dir, filename), validated.buffer);

    // Абсолютный URL: API_PUBLIC_URL (пустая строка → относительный путь).
    const base = configuration().API_PUBLIC_URL.replace(/\/+$/, '');
    return base ? `${base}/uploads/${tenantId}/${filename}` : `/uploads/${tenantId}/${filename}`;
  }
}
