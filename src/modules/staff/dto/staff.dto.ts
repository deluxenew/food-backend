import { z } from 'zod';

export const staffInviteSchema = z
  .object({
    email: z.string().email().max(200).optional(),
    phone: z.string().regex(/^\+?[0-9]{10,15}$/).optional(),
    role: z.enum(['MANAGER', 'STAFF', 'COURIER']),
  })
  .refine((v) => Boolean(v.email || v.phone), { message: 'Нужен email или phone' });

export const staffAcceptSchema = z.object({
  code: z.string().min(16).max(200),
  name: z.string().min(1).max(200),
  password: z.string().min(8).max(200),
});

export const staffRoleSchema = z.object({ role: z.enum(['TENANT_OWNER', 'MANAGER', 'STAFF', 'COURIER']) });

export type StaffInviteDto = z.infer<typeof staffInviteSchema>;
export type StaffAcceptDto = z.infer<typeof staffAcceptSchema>;
export type StaffRoleDto = z.infer<typeof staffRoleSchema>;
