import { z } from 'zod';

export const createPaymentSchema = z.object({
  orderId: z.string().uuid(),
  method: z.enum(['CASH', 'CARD', 'ONLINE']),
  provider: z.enum(['mock', 'yookassa', 'cloudpayments']).optional(),
});

/** S2: uuid-параметр GET /payments/:id (валидация через zodPipe). */
export const uuidParamSchema = z.string().uuid();

export const webhookEventSchema = z.object({
  providerPaymentId: z.string().min(1),
  status: z.enum(['succeeded', 'failed']),
  eventId: z.string().min(1).optional(),
});

export type CreatePaymentDto = z.infer<typeof createPaymentSchema>;
export type WebhookEventDto = z.infer<typeof webhookEventSchema>;