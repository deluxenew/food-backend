import { z } from 'zod';

/** Публичная проверка промокода в checkout (корзина уже знает суммы). */
export const promoValidateSchema = z.object({
  code: z.string().trim().min(1).max(40),
  subtotalKopecks: z.coerce.number().int().min(0).default(0),
  deliveryFeeKopecks: z.coerce.number().int().min(0).default(0),
});

/** Создание акции с первым кодом (владелец/менеджер). */
export const promoCreateSchema = z.object({
  name: z.string().trim().min(2).max(120),
  type: z.enum(['PERCENT', 'FIXED', 'FREE_DELIVERY']),
  value: z.coerce.number().int().min(0).max(1_000_000).default(0),
  code: z.string().trim().min(2).max(40),
  minOrderKopecks: z.coerce.number().int().min(0).default(0),
  maxDiscountKopecks: z.coerce.number().int().min(1).nullable().optional(),
  usageLimit: z.coerce.number().int().min(1).nullable().optional(),
  startsAt: z.string().datetime().nullable().optional(),
  endsAt: z.string().datetime().nullable().optional(),
});

export type PromoValidateDto = z.infer<typeof promoValidateSchema>;
export type PromoCreateDto = z.infer<typeof promoCreateSchema>;
