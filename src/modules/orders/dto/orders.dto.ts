import { z } from 'zod';

const phonePattern = /^\+?[0-9]{10,15}$/;

export const orderItemSchema = z.object({
  productId: z.string().uuid(),
  quantity: z.number().int().min(1).max(99),
  // [{modifierId, optionId}] — опции модификаторов продукта.
  modifiers: z
    .array(z.object({ modifierId: z.string().uuid(), optionId: z.string().uuid() }))
    .max(20)
    .default([]),
  comment: z.string().max(300).optional(),
});

/**
 * Адрес доставки. lat/lon опциональны: витрина может отдавать только текст —
 * тогда проверка зоны и дистанция пропускаются, тариф = базовый.
 */
export const deliveryAddressSchema = z.object({
  lat: z.number().min(-90).max(90).optional(),
  lon: z.number().min(-180).max(180).optional(),
  text: z.string().max(300).optional(),
});

export const createOrderSchema = z.object({
  orderType: z.enum(['DINE_IN', 'TAKEAWAY', 'DELIVERY']),
  items: z.array(orderItemSchema).min(1).max(50),
  comment: z.string().max(1000).optional(),
  // Промокод корзины (скидка применяется к заказу и фиксируется в discount_kopecks).
  promoCode: z.string().trim().min(1).max(40).optional(),
  // Предзаказ ко времени: ISO-дата в будущем (окно — scheduling.ts); null/отсутствие = «сейчас».
  scheduledAt: z.string().datetime().nullable().optional(),
  // QR-заказ за столом (DINE_IN): стол из QR-токена.
  tableId: z.string().uuid().optional(),
  tableLabel: z.string().max(40).optional(),
  deliveryAddress: deliveryAddressSchema.optional(),
  // Гостевой заказ: имя/телефон для доставки и связи.
  customerName: z.string().min(1).max(200).optional(),
  customerPhone: z.string().regex(phonePattern).optional(),
}).refine((v) => v.orderType !== 'DELIVERY' || v.deliveryAddress !== undefined, {
  message: 'Для DELIVERY нужен deliveryAddress',
  path: ['deliveryAddress'],
});

export const orderListQuerySchema = z.object({
  status: z.enum(['CREATED', 'CONFIRMED', 'COOKING', 'READY', 'DELIVERING', 'COMPLETED', 'CANCELLED']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const statusUpdateSchema = z.object({
  status: z.enum(['CONFIRMED', 'COOKING', 'READY', 'DELIVERING', 'COMPLETED']),
  version: z.number().int().positive(),
});

export const cancelOrderSchema = z.object({
  reason: z.string().max(500).optional(),
  version: z.number().int().positive().optional(),
});

/** R1.5a: отмена клиентом — причина обязательна (1–200). */
export const customerCancelSchema = z.object({
  reason: z.string().min(1).max(200),
  version: z.number().int().positive().optional(),
});

export type CustomerCancelDto = z.infer<typeof customerCancelSchema>;

/** UUID-параметр :id — иначе невалидный uuid уходит в PG и даёт 500. */
export const uuidParamSchema = z.string().uuid();

export type OrderItemDto = z.infer<typeof orderItemSchema>;
export type CreateOrderDto = z.infer<typeof createOrderSchema>;
export type OrderListQuery = z.infer<typeof orderListQuerySchema>;
export type StatusUpdateDto = z.infer<typeof statusUpdateSchema>;
export type CancelOrderDto = z.infer<typeof cancelOrderSchema>;