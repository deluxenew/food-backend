import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import type { MulterFile } from '../../common/uploads/image-file';
import { assertImageFile } from '../../common/uploads/image-file';
import { STORAGE_PROVIDER } from '../../common/storage/storage.module';
import type { StorageProvider } from '../../common/storage/storage-provider';
import { withTenantTx, type TenantTx } from '../../database/with-tenant-tx';
import { files, type FILE_CATEGORIES } from '../../database/schema/tenant/files';
import { tenantSettings } from '../../database/schema/tenant/tenant-settings';
import { writeOutboxEvent } from '../outbox/outbox.service';
import type { FileCategoryDto } from './dto/files.dto';

/** Квота хранилища по умолчанию — 1 ГиБ (миграция 012, колонка max_storage_bytes). */
export const DEFAULT_MAX_STORAGE_BYTES = 1024 * 1024 * 1024;
/** Порог предупреждения о заполнении хранилища (0.9 = 90%). */
export const QUOTA_WARN_FRACTION = 0.9;

/** Запись реестра файла — то, что отдаётся API (key провайдера НЕ наружу). */
export interface FileRecord {
  id: string;
  category: (typeof FILE_CATEGORIES)[number];
  url: string;
  contentType: string;
  sizeBytes: number;
  originalName: string | null;
  createdAt: string;
}

/** Сводка использования хранилища тенанта (квота — фаза 5). */
export interface StorageUsage {
  usedBytes: number;
  fileCount: number;
}

type FileRow = typeof files.$inferSelect;

function toRecord(row: FileRow): FileRecord {
  return {
    id: row.id,
    category: row.category,
    url: row.url,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    originalName: row.originalName,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Файлы тенанта: загрузка в провайдер хранилища + реестр в тенантовой схеме,
 * список/карточка/usage, soft-delete с outbox-событием file.deleted
 * (физическое удаление из облака — асинхронный cleanup-воркер, фаза 3).
 *
 * Ключ файла: `tenant-<tenantId>/<category>/<uuid>.<ext>` — изоляция тенанта
 * на уровне префикса ключа провайдера. Валидация — общий assertImageFile
 * (jpeg/png/webp ≤5 МБ, magic bytes). Все таблицы — только через withTenantTx.
 */
@Injectable()
export class FilesService {
  constructor(@Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider) {}

  /**
   * Загрузка: валидация → storage.upload → квота+insert в реестр (транзакция).
   *
   * Квота (фаза 5): строка tenant_settings блокируется (FOR UPDATE) — проверки
   * квоты параллельных загрузок одного тенанта сериализованы; used + размер
   * файла > max_storage_bytes → 422 STORAGE_QUOTA_EXCEEDED {usedBytes, maxBytes}.
   * При любом провале транзакции объект удаляется из провайдера (без сирот).
   * Пересечение порога 90% (снизу вверх) → outbox storage.quota_warning
   * (telegram-уведомление владельцам тенанта, диспетчер).
   */
  async upload(
    tenantId: string,
    category: FileCategoryDto,
    file: MulterFile | undefined,
    originalName?: string,
  ): Promise<FileRecord> {
    const { file: validated, ext } = assertImageFile(file);
    const key = `tenant-${tenantId}/${category}/${randomUUID()}.${ext}`;
    const url = await this.storage.upload(validated.buffer, key, validated.mimetype);

    try {
      return await withTenantTx(tenantId, async (tx) => {
        // Квота: lock строки настроек тенанта (сериализация параллельных загрузок).
        const [settings] = await tx
          .select({ maxStorageBytes: tenantSettings.maxStorageBytes })
          .from(tenantSettings)
          .where(eq(tenantSettings.tenantId, tenantId))
          .for('update')
          .limit(1);
        const maxBytes = settings?.maxStorageBytes ?? DEFAULT_MAX_STORAGE_BYTES;

        // SUM(bigint) → ::bigint: pg отдаёт string (без ::int — переполнение
        // при квоте > 2 ГиБ); Number() нормализует для арифметики квоты.
        const [usage] = await tx
          .select({ usedBytes: sql<string>`COALESCE(SUM(${files.sizeBytes}), 0)::bigint` })
          .from(files)
          .where(and(eq(files.tenantId, tenantId), isNull(files.deletedAt)))
          .limit(1);
        const usedBytes = Number(usage?.usedBytes ?? 0);

        if (maxBytes > 0 && usedBytes + validated.size > maxBytes) {
          throw new AppError(
            ErrorCode.STORAGE_QUOTA_EXCEEDED,
            'Превышен лимит хранилища тенанта',
            { usedBytes, maxBytes, attemptedBytes: validated.size },
          );
        }

        const [row] = await tx
          .insert(files)
          .values({
            tenantId,
            category,
            key,
            originalName: originalName?.slice(0, 255) ?? null,
            contentType: validated.mimetype,
            sizeBytes: validated.size,
            url,
          })
          .returning();

        // Пересечение 90% квоты (снизу вверх) — одно предупреждение на переход.
        const newUsed = usedBytes + validated.size;
        if (maxBytes > 0 && usedBytes < QUOTA_WARN_FRACTION * maxBytes && newUsed >= QUOTA_WARN_FRACTION * maxBytes) {
          await writeOutboxEvent(tx, {
            eventType: 'storage.quota_warning',
            aggregateType: 'storage',
            aggregateId: tenantId,
            tenantId,
            payload: { v: 1, tenantId, usedBytes: newUsed, maxBytes, percent: Math.floor((newUsed / maxBytes) * 100) },
          });
        }
        return toRecord(row!);
      });
    } catch (err) {
      // Квота/инфраструктура: объект уже в провайдере — убираем, чтобы не плодить сироты.
      await this.storage.delete(key).catch(() => undefined);
      throw err;
    }
  }

  /** Список живых файлов тенанта (опциональный фильтр категории), новые первыми. */
  async list(tenantId: string, category?: FileCategoryDto): Promise<FileRecord[]> {
    return withTenantTx(tenantId, async (tx) => {
      const conditions = [eq(files.tenantId, tenantId), isNull(files.deletedAt)];
      if (category) conditions.push(eq(files.category, category));
      const rows = await tx
        .select()
        .from(files)
        .where(and(...conditions))
        .orderBy(desc(files.createdAt))
        .limit(500);
      return rows.map(toRecord);
    });
  }

  /** Карточка файла тенанта (только живые) → 404, если нет/чужой/удалён. */
  async getById(tenantId: string, id: string): Promise<FileRecord> {
    return withTenantTx(tenantId, async (tx) => {
      const [row] = await tx
        .select()
        .from(files)
        .where(and(eq(files.id, id), eq(files.tenantId, tenantId), isNull(files.deletedAt)))
        .limit(1);
      if (!row) {
        throw new AppError(ErrorCode.NOT_FOUND, 'Файл не найден');
      }
      return toRecord(row);
    });
  }

  /**
   * URL живого файла реестра для вставки в другие таблицы (imageId товара
   * меню → imageUrl). Изоляция та же, что у getById: id + tenantId + не удалён.
   * Нет/чужой/удалён → 422 VALIDATION_ERROR (details.imageId): ссылка на
   * чужой файл недопустима (запрет «проноса» картинок между тенантами).
   * Вызывается внутри ЧУЖОЙ транзакции (tx из меню-сервиса) — атомарность
   * резолва и записи товара в одной транзакции.
   */
  async resolveUrlInTx(tx: TenantTx, tenantId: string, fileId: string): Promise<string> {
    const [row] = await tx
      .select()
      .from(files)
      .where(and(eq(files.id, fileId), eq(files.tenantId, tenantId), isNull(files.deletedAt)))
      .limit(1);
    if (!row) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Файл не найден или удалён', { imageId: fileId });
    }
    return row.url;
  }

  /** Сводка: суммарный размер и число живых файлов (основа квоты, фаза 5). */
  async getUsage(tenantId: string): Promise<StorageUsage> {
    return withTenantTx(tenantId, async (tx) => {
      const [row] = await tx
        .select({
          usedBytes: sql<number>`COALESCE(SUM(${files.sizeBytes}), 0)::int`,
          fileCount: sql<number>`COUNT(*)::int`,
        })
        .from(files)
        .where(and(eq(files.tenantId, tenantId), isNull(files.deletedAt)))
        .limit(1);
      return { usedBytes: row?.usedBytes ?? 0, fileCount: row?.fileCount ?? 0 };
    });
  }

  /**
   * Soft-delete: deleted_at + outbox file.deleted в той же транзакции.
   * Физическое удаление из провайдера — асинхронно (cleanup-воркер, фаза 3):
   * повторная доставка идемпотентна (delete отсутствующего ключа — успех).
   */
  async softDelete(tenantId: string, id: string): Promise<void> {
    await withTenantTx(tenantId, async (tx) => {
      const [updated] = await tx
        .update(files)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(files.id, id), eq(files.tenantId, tenantId), isNull(files.deletedAt)))
        .returning({ key: files.key });
      if (!updated) {
        throw new AppError(ErrorCode.NOT_FOUND, 'Файл не найден');
      }
      await writeOutboxEvent(tx, {
        eventType: 'file.deleted',
        aggregateType: 'file',
        aggregateId: id,
        payload: { key: updated.key, tenantId },
        tenantId,
      });
    });
  }
}