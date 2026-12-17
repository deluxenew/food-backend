import { Injectable } from '@nestjs/common';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertImageFile, type MulterFile } from '../../common/uploads/image-file';
import { configuration } from '../../config/configuration';

/**
 * Хранение аватаров пользователей (O1): memoryStorage multer → диск
 * UPLOAD_DIR/avatars/<userId>.<ext>. Имя файла фиксировано на пользователя —
 * повторная загрузка перезаписывает слот; файл СТАРОГО расширения (при смене
 * формата) удаляется best-effort. Валидация та же, что у фото меню:
 * jpeg/png/webp ≤5 МБ, magic bytes (общий assertImageFile). Без native-модулей.
 */
@Injectable()
export class AvatarUploadService {
  async saveAvatar(userId: string, file: MulterFile | undefined, previousUrl?: string | null): Promise<string> {
    const { file: validated, ext } = assertImageFile(file);

    const dir = path.resolve(configuration().UPLOAD_DIR, 'avatars');
    await mkdir(dir, { recursive: true });
    const filename = `${userId}.${ext}`;
    await writeFile(path.join(dir, filename), validated.buffer);

    // Смена расширения: старый файл удаляем (best-effort — отсутствие не роняет).
    if (previousUrl) {
      const previous = path.basename(previousUrl);
      if (previous && previous !== filename) {
        try {
          await unlink(path.join(dir, previous));
        } catch {
          // best-effort: файл мог быть удалён вручную
        }
      }
    }

    // Абсолютный URL: API_PUBLIC_URL (пустая строка → относительный путь),
    // как у фото меню — статика отдаётся вне /api-префикса с CORP.
    const base = configuration().API_PUBLIC_URL.replace(/\/+$/, '');
    return base ? `${base}/uploads/avatars/${filename}` : `/uploads/avatars/${filename}`;
  }
}
