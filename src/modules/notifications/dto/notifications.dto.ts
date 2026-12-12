import { z } from 'zod';

export const pushSubscribeSchema = z.object({
  endpoint: z.string().url(),
  p256dh: z.string().min(1),
  auth: z.string().min(1),
  customerId: z.string().uuid().nullable().optional(),
});

export const pushUnsubscribeSchema = z.object({
  endpoint: z.string().url(),
});

export type PushSubscribeDto = z.infer<typeof pushSubscribeSchema>;
export type PushUnsubscribeDto = z.infer<typeof pushUnsubscribeSchema>;