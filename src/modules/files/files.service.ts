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
import { writeOutboxEvent } from '../outbox/outbox.service';
import type { FileCategoryDto } from './dto/files.dto';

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

  /** Загрузка: валидация → storage.upload → insert в реестр (одна транзакция). */
  async upload(
    tenantId: string,
    category: FileCategoryDto,
    file: MulterFile | undefined,
    originalName?: string,
  ): Promise<FileRecord> {
    const { file: validated, ext } = assertImageFile(file);
    const key = `tenant-${tenantId}/${category}/${randomUUID()}.${ext}`;
    const url = await this.storage.upload(validated.buffer, key, validated.mimetype);

    return withTenantTx(tenantId, async (tx) => {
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
      return toRecord(row!);
    });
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