import { z } from 'zod';
import { emailField } from '../../../common/dto/email';
import { paginationQuerySchema } from '../../../common/dto/pagination.dto';

export const createTenantSchema = z.object({
  name: z.string().min(1).max(200),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/, 'Слаг: латиница, цифры, дефис (3–48 символов)'),
  plan: z.enum(['FREE', 'BASIC', 'BUSINESS', 'PREMIUM']).default('FREE'),
  ownerName: z.string().min(1).max(200).optional(),
  ownerEmail: emailField.optional(),
  ownerPassword: z.string().min(8).max(200).optional(),
});

export const tenantStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'SUSPENDED', 'CANCELLED']),
});

/**
 * Публичный каталог точек (GET /tenants): поиск + популярные + пагинация.
 * Жёсткий предел размера ответа — 50 (limit), offset не даёт уйти глубоко
 * по каталогу без постраничной выгрузки.
 */
export const DIRECTORY_MAX_LIMIT = 50;
export const directoryQuerySchema = z.object({
  // Минимальная длина поискового запроса после trim — 1 символ; максимум 120.
  q: z.string().trim().min(1).max(120).optional(),
  popular: z
    .union([z.literal('true'), z.literal('false')])
    .optional()
    .transform((value) => (value === undefined ? undefined : value === 'true')),
  limit: z.coerce.number().int().min(1).max(DIRECTORY_MAX_LIMIT).optional(),
  offset: z.coerce.number().int().min(0).max(1000).default(0),
});

export type DirectoryQueryDto = z.infer<typeof directoryQuerySchema>;

export const tenantPlanSchema = z.object({
  plan: z.enum(['FREE', 'BASIC', 'BUSINESS', 'PREMIUM']),
});

/**
 * Окно рабочих часов: день mon..sun + время 'HH:MM' (24-часовой формат).
 * Формат времени совпадает с парсером (src/modules/orders/working-hours.ts),
 * чтобы в хранилище не попадало то, что парсер отбросит.
 */
const workingHoursWindowSchema = z.object({
  day: z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']),
  open: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Формат времени: HH:MM'),
  close: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Формат времени: HH:MM'),
});

export const settingsPatchSchema = z.object({
  logoUrl: z.string().max(500).nullable().optional(),
  colors: z.record(z.string(), z.string()).optional(),
  // Контракт часов — МАССИВ окон [{day, open, close}]; пустой массив [] = 24/7.
  workingHours: z.array(workingHoursWindowSchema).optional(),
  // GeoJSON Polygon: { type: 'Polygon', coordinates: [[[lon,lat],...]] }
  deliveryZone: z
    .object({
      type: z.literal('Polygon'),
      coordinates: z.array(z.array(z.tuple([z.number(), z.number()]))),
    })
    .nullable()
    .optional(),
  deliveryBaseFeeKopecks: z.number().int().nonnegative().optional(),
  deliveryPerKmKopecks: z.number().int().nonnegative().optional(),
  minOrderKopecks: z.number().int().nonnegative().optional(),
  acceptsOrders: z.boolean().optional(),
});

export const auditQuerySchema = z.object({
  tenantId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

/** UUID-параметр :id — иначе невалидный uuid уходит в PG и даёт 500. */
export const uuidParamSchema = z.string().uuid();

/** Query списка платформенных инвойсов: фильтры + пагинация (контракт B-SA2). */
export const invoiceQuerySchema = paginationQuerySchema.extend({
  tenantId: z.string().uuid().optional(),
  status: z.enum(['PENDING', 'PAID', 'VOID']).optional(),
});

/** Статус подписки: ACTIVE/PAST_DUE/CANCELLED (даты не меняются — только status). */
export const subscriptionStatusPatchSchema = z.object({
  status: z.enum(['ACTIVE', 'PAST_DUE', 'CANCELLED']),
});

export type CreateTenantDto = z.infer<typeof createTenantSchema>;
export type TenantStatusDto = z.infer<typeof tenantStatusSchema>;
export type TenantPlanDto = z.infer<typeof tenantPlanSchema>;
export type SettingsPatchDto = z.infer<typeof settingsPatchSchema>;
export type AuditQueryDto = z.infer<typeof auditQuerySchema>;
export type InvoiceQueryDto = z.infer<typeof invoiceQuerySchema>;
export type SubscriptionStatusDto = z.infer<typeof subscriptionStatusPatchSchema>;