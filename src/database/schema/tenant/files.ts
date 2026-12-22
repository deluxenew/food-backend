import { isNull } from 'drizzle-orm';
import { index, bigint, pgTable, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';

/** Категории файлов (CHECK в миграции 011; zod-enum DTO берёт отсюда). */
export const FILE_CATEGORIES = ['menu', 'avatar', 'logo', 'banner', 'other'] as const;

/**
 * Реестр файлов тенанта (key — путь в провайдере хранилища, url — публичный URL).
 * Soft-delete через deleted_at: физическое удаление из облака асинхронно
 * (outbox-событие file.deleted → cleanup-воркер).
 */
export const files = pgTable(
  'files',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    category: varchar('category', { length: 20 })
      .$type<(typeof FILE_CATEGORIES)[number]>()
      .notNull(),
    key: varchar('key', { length: 500 }).notNull(),
    originalName: varchar('original_name', { length: 255 }),
    contentType: varchar('content_type', { length: 100 }).notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    url: varchar('url', { length: 1000 }).notNull(),
    createdBy: uuid('created_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('files_key_idx').on(table.key),
    index('files_tenant_created_idx')
      .on(table.tenantId, table.createdAt)
      .where(isNull(table.deletedAt)),
    index('files_tenant_category_idx')
      .on(table.tenantId, table.category)
      .where(isNull(table.deletedAt)),
  ],
);