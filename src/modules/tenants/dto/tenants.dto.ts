import { z } from 'zod';

export const createTenantSchema = z.object({
  name: z.string().min(1).max(200),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/, 'Слаг: латиница, цифры, дефис (3–48 символов)'),
  plan: z.enum(['FREE', 'BASIC', 'BUSINESS', 'PREMIUM']).default('FREE'),
  ownerName: z.string().min(1).max(200).optional(),
  ownerEmail: z.string().email().max(200).optional(),
  ownerPassword: z.string().min(8).max(200).optional(),
});

export const tenantStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'SUSPENDED', 'CANCELLED']),
});

export const tenantPlanSchema = z.object({
  plan: z.enum(['FREE', 'BASIC', 'BUSINESS', 'PREMIUM']),
});

export const settingsPatchSchema = z.object({
  logoUrl: z.string().max(500).nullable().optional(),
  colors: z.record(z.string(), z.string()).optional(),
  workingHours: z.record(z.string(), z.unknown()).optional(),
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

export type CreateTenantDto = z.infer<typeof createTenantSchema>;
export type TenantStatusDto = z.infer<typeof tenantStatusSchema>;
export type TenantPlanDto = z.infer<typeof tenantPlanSchema>;
export type SettingsPatchDto = z.infer<typeof settingsPatchSchema>;
export type AuditQueryDto = z.infer<typeof auditQuerySchema>;