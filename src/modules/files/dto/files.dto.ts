import { z } from 'zod';
import { FILE_CATEGORIES } from '../../../database/schema/tenant/files';

/**
 * DTO файлов (zod v4, единственный источник валидации — zodPipe).
 * Категории — единый список с CHECK-констрейнтом миграции 011 (FILE_CATEGORIES).
 */
export const fileCategorySchema = z.enum(FILE_CATEGORIES);
export type FileCategoryDto = z.infer<typeof fileCategorySchema>;

/** GET /tenant/files — фильтр по категории (опционально). */
export const fileListQuerySchema = z.object({
  category: fileCategorySchema.optional(),
});
export type FileListQueryDto = z.infer<typeof fileListQuerySchema>;

/** POST /tenant/files/upload — категория обязательна (query-параметр). */
export const fileUploadQuerySchema = z.object({
  category: fileCategorySchema,
});
export type FileUploadQueryDto = z.infer<typeof fileUploadQuerySchema>;