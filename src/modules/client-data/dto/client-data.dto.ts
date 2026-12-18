import { z } from 'zod';

export const favoriteBodySchema = z.object({
  productId: z.string().uuid(),
});

export const addressSchema = z.object({
  id: z.string().uuid().optional(),
  label: z.string().min(1).max(100),
  text: z.string().min(1).max(300),
  lat: z.number().min(-90).max(90).optional(),
  lon: z.number().min(-180).max(180).optional(),
});

export type FavoriteBodyDto = z.infer<typeof favoriteBodySchema>;
export type AddressDto = z.infer<typeof addressSchema>;
