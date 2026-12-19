import { z } from 'zod';

export const deliveryStatusUpdateSchema = z.object({
  status: z.enum(['PICKED_UP', 'DELIVERING', 'DELIVERED']),
});

export const feeCalcSchema = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
});

export const courierAssignSchema = z.object({
  courierId: z.string().uuid(),
});

/** R1.1c: живая геопозиция курьера (широта/долгота в градусах). */
export const courierLocationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
});

export type CourierLocationDto = z.infer<typeof courierLocationSchema>;

/** Публичная оценка доставленного заказа (витрина): звёзды 1–5. */
export const orderRatingSchema = z.object({
  stars: z.number().int().min(1).max(5),
  /** Сверка с телефоном заказа; обязателен, если телефон у заказа есть. */
  customerPhone: z
    .string()
    .regex(/^\+?[0-9]{10,15}$/)
    .optional(),
});

/** Ручная коррекция рейтинга курьера владельцем: сотые 0–500 или null (сброс). */
export const courierRatingOverrideSchema = z.object({
  ratingHundredths: z.number().int().min(0).max(500).nullable(),
});

export type DeliveryStatusUpdateDto = z.infer<typeof deliveryStatusUpdateSchema>;
export type FeeCalcDto = z.infer<typeof feeCalcSchema>;
export type CourierAssignDto = z.infer<typeof courierAssignSchema>;
export type OrderRatingDto = z.infer<typeof orderRatingSchema>;
/** R1.1a: период заработка курьера — ISO-даты YYYY-MM-DD (from ≤ to). */
export const courierEarningsQuerySchema = z
  .object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'from: ожидался формат YYYY-MM-DD').optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'to: ожидался формат YYYY-MM-DD').optional(),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { message: 'from не может быть позже to' });

export type CourierRatingOverrideDto = z.infer<typeof courierRatingOverrideSchema>;
export type CourierEarningsQueryDto = z.infer<typeof courierEarningsQuerySchema>;