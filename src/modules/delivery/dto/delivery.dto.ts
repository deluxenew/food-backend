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

export type DeliveryStatusUpdateDto = z.infer<typeof deliveryStatusUpdateSchema>;
export type FeeCalcDto = z.infer<typeof feeCalcSchema>;
export type CourierAssignDto = z.infer<typeof courierAssignSchema>;