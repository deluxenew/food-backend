import { z } from 'zod';

export const activeAdsQuerySchema = z.object({
  placement: z.enum(['MENU_BOTTOM', 'CART', 'ORDER_STATUS', 'PROMO_PAGE']),
  sessionId: z.string().min(1).max(120),
  orderType: z.enum(['PICKUP', 'DELIVERY']).optional(),
});

export const campaignCreateSchema = z.object({
  tenantId: z.string().uuid().nullable().optional(),
  name: z.string().min(1).max(200),
  type: z.enum(['BANNER', 'POPUP', 'PUSH']),
  placement: z.enum(['MENU_BOTTOM', 'CART', 'ORDER_STATUS', 'PROMO_PAGE']),
  targeting: z.record(z.string(), z.unknown()).optional(),
  startsAt: z.string().datetime().nullable().optional(),
  endsAt: z.string().datetime().nullable().optional(),
  isActive: z.boolean().optional(),
  priority: z.number().int().optional(),
});

export const campaignUpdateSchema = campaignCreateSchema.partial();

/** UUID-параметры маршрутов платформы (B-SA4): :id кампании, :creativeId. */
export const uuidParamSchema = z.string().uuid();

/**
 * S7: внешний URL только http/https. z.string().url() пропускает javascript:/
 * data:/vbscript: (валидные URL по парсингу) — а ctaUrl/imageUrl рендерятся
 * в href/img на витрине → stored XSS. Protocol-refine закрывает вектор.
 */
const externalUrlSchema = z
  .string()
  .url()
  .refine(
    (value) => {
      try {
        const protocol = new URL(value).protocol;
        return protocol === 'http:' || protocol === 'https:';
      } catch {
        return false;
      }
    },
    'URL должен быть http или https',
  );

export const creativeCreateSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(500).nullable().optional(),
  imageUrl: externalUrlSchema.nullable().optional(),
  ctaText: z.string().max(100).nullable().optional(),
  ctaUrl: externalUrlSchema.nullable().optional(),
  sortOrder: z.number().int().optional(),
});

export const trackImpressionSchema = z.object({
  creativeId: z.string().uuid(),
  sessionId: z.string().min(1).max(120),
});

export const trackClickSchema = z.object({
  creativeId: z.string().uuid(),
  sessionId: z.string().min(1).max(120),
});

export type ActiveAdsQuery = z.infer<typeof activeAdsQuerySchema>;
export type CampaignCreateDto = z.infer<typeof campaignCreateSchema>;
export type CampaignUpdateDto = z.infer<typeof campaignUpdateSchema>;
export type CreativeCreateDto = z.infer<typeof creativeCreateSchema>;
export type TrackImpressionDto = z.infer<typeof trackImpressionSchema>;
export type TrackClickDto = z.infer<typeof trackClickSchema>;