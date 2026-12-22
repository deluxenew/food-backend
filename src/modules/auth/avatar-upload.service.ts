import { Inject, Injectable } from '@nestjs/common';
import path from 'node:path';
import { assertImageFile, type MulterFile } from '../../common/uploads/image-file';
import { STORAGE_PROVIDER } from '../../common/storage/storage.module';
import type { StorageProvider } from '../../common/storage/storage-provider';

/**
 * Хранение аватаров пользователей (O1, фаза 3): файл через StorageProvider
 * (local-диск UPLOAD_DIR или Яндекс.Облако Object Storage) по стабильному
 * ключу `avatars/<userId>.<ext>` — слот фиксирован на пользователя: повторная
 * загрузка перезаписывает объект; файл СТАРОГО расширения (при смене формата)
 * удаляется best-effort. URL — `getPublicUrl` провайдера (local:
 * `${API_PUBLIC_URL}/uploads/avatars/…`, статика вне /api, CORP cross-origin).
 *
 * Ключ НЕ тенантовый и реестр files не заводится: аватар — контент
 * public-пользователя (SUPER_ADMIN вообще без tenantId; запись живёт в
 * public.users.avatarUrl), менеджер файлов тенанта аватары не управляет.
 * Валидация та же, что у фото меню: jpeg/png/webp ≤5 МБ, magic bytes.
 */
@Injectable()
export class AvatarUploadService {
  constructor(@Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider) {}

  async saveAvatar(userId: string, file: MulterFile | undefined, previousUrl?: string | null): Promise<string> {
    const { file: validated, ext } = assertImageFile(file);
    const filename = `${userId}.${ext}`;
    const key = `avatars/${filename}`;

    const url = await this.storage.upload(validated.buffer, key, validated.mimetype);

    // Смена расширения: старый объект удаляем (best-effort — отсутствие не роняет;
    // провайдер идемпотентен: ENOENT/S3-отсутствие = успех).
    if (previousUrl) {
      const previous = path.basename(previousUrl);
      if (previous && previous !== filename) {
        try {
          await this.storage.delete(`avatars/${previous}`);
        } catch {
          // best-effort: объект мог быть удалён вручную
        }
      }
    }

    return url;
  }
}