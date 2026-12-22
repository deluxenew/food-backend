import { z } from 'zod';

/**
 * Иконка в формате "set:name" (iconify: fluent-emoji:burrito и т.п.).
 * Семантика patch: отсутствует — не менять; null — очистить; строка — установить.
 */
export const iconSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*:[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(64)
  .nullable()
  .optional();

export const categoryCreateSchema = z.object({
  name: z.string().min(1).max(200),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,98}[a-z0-9]$/),
  description: z.string().max(1000).optional(),
  sortOrder: z.number().int().min(0).default(0),
  isActive: z.boolean().default(true),
  icon: iconSchema,
});

export const categoryPatchSchema = categoryCreateSchema.partial();

/**
 * Ссылка на файл из реестра (менеджер файлов, `/tenant/files`): резолвится
 * в imageUrl товара внутри той же транзакции. Patch-семантика: отсутствует —
 * не менять; null — очистить; uuid — URL живого файла (нет/чужой/удалён →
 * 422 VALIDATION_ERROR `{imageId}`). Приоритет над `imageUrl` (legacy-путь).
 */
export const imageIdSchema = z.string().uuid().nullable().optional();

export const productCreateSchema = z.object({
  categoryId: z.string().uuid(),
  name: z.string().min(1).max(200),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,98}[a-z0-9]$/),
  description: z.string().max(2000).optional(),
  priceKopecks: z.number().int().nonnegative(),
  oldPriceKopecks: z.number().int().nonnegative().nullable().optional(),
  imageUrl: z.string().max(500).optional(),
  imageId: imageIdSchema,
  isAvailable: z.boolean().default(true),
  preparationTimeMin: z.number().int().min(1).max(180).default(10),
  weightGrams: z.number().int().positive().nullable().optional(),
  calories: z.number().int().positive().nullable().optional(),
  tags: z.array(z.string().max(50)).max(20).default([]),
  sortOrder: z.number().int().min(0).default(0),
  icon: iconSchema,
});

export const productPatchSchema = productCreateSchema.partial().extend({
  categoryId: z.string().uuid().optional(),
});

export const availabilitySchema = z.object({
  isAvailable: z.boolean(),
});

export const modifierCreateSchema = z.object({
  name: z.string().min(1).max(100),
  isRequired: z.boolean().default(false),
  maxSelect: z.number().int().min(1).max(20).default(1),
  sortOrder: z.number().int().min(0).default(0),
});

export const modifierOptionCreateSchema = z.object({
  name: z.string().min(1).max(100),
  priceDeltaKopecks: z.number().int().default(0),
  isDefault: z.boolean().default(false),
  sortOrder: z.number().int().min(0).default(0),
});

export const modifierPatchSchema = modifierCreateSchema.partial();

export const modifierOptionPatchSchema = modifierOptionCreateSchema.partial();

export type CategoryCreateDto = z.infer<typeof categoryCreateSchema>;
export type CategoryPatchDto = z.infer<typeof categoryPatchSchema>;
export type ProductCreateDto = z.infer<typeof productCreateSchema>;
export type ProductPatchDto = z.infer<typeof productPatchSchema>;
export type AvailabilityDto = z.infer<typeof availabilitySchema>;
export type ModifierCreateDto = z.infer<typeof modifierCreateSchema>;
export type ModifierOptionCreateDto = z.infer<typeof modifierOptionCreateSchema>;
export type ModifierPatchDto = z.infer<typeof modifierPatchSchema>;
export type ModifierOptionPatchDto = z.infer<typeof modifierOptionPatchSchema>;