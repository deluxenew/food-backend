import { z } from 'zod';

/**
 * Slug шаблона уведомления (B-SA4′): паритет varchar(100) и конвенции сида
 * (нижний регистр, цифры, подчёркивание/дефис; первый символ — алфавитно-цифровой).
 */
export const templateSlugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,99}$/, 'Slug: латиница строчная, цифры, подчёркивание, дефис (1–100 символов)');

/**
 * Каналы доставки: НЕпустой массив без дублей. SMS — легаси-значение (сиды/БД):
 * канал выключен (SMS_ENABLED=false), сообщения только логируются.
 */
export const templateChannelsSchema = z
  .array(z.enum(['PUSH', 'EMAIL', 'SMS']))
  .min(1, 'Нужен хотя бы один канал')
  .refine((channels) => new Set(channels).size === channels.length, { message: 'Каналы не должны повторяться' });

/** Создание шаблона: isActive опционален (по умолчанию true — в сервисе). */
export const templateCreateSchema = z.object({
  slug: templateSlugSchema,
  titleTemplate: z.string().min(1).max(200),
  bodyTemplate: z.string().min(1).max(5000),
  channels: templateChannelsSchema,
  isActive: z.boolean().optional(),
});

/** Частичный PATCH шаблона (паритет campaignUpdateSchema: partial без «не пусто»). */
export const templateUpdateSchema = templateCreateSchema.partial();

/** UUID-параметр маршрутов платформы (B-SA4′): :id шаблона. */
export const templateIdParamSchema = z.string().uuid();

export type TemplateCreateDto = z.infer<typeof templateCreateSchema>;
export type TemplateUpdateDto = z.infer<typeof templateUpdateSchema>;