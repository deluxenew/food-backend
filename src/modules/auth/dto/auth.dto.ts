import { z } from 'zod';

/** Email ИЛИ телефон + пароль. */
export const loginSchema = z.object({
  email: z.string().email().max(200).optional(),
  phone: z.string().regex(/^\+?[0-9]{10,15}$/).optional(),
  password: z.string().min(1).max(200),
}).refine((v) => v.email || v.phone, { message: 'Нужен email или phone' });

export const registerSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(8, 'Пароль минимум 8 символов').max(200),
  name: z.string().min(1).max(200),
  phone: z.string().regex(/^\+?[0-9]{10,15}$/).optional(),
  tenant: z.object({
    name: z.string().min(1).max(200),
    // Слаг будущей точки: латиница, цифры, дефис.
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/, 'Слаг: латиница, цифры, дефис (3–48 символов)'),
    phone: z.string().regex(/^\+?[0-9]{10,15}$/).optional(),
  }),
});

export const refreshSchema = z.object({
  refreshToken: z.string().min(32).max(200),
});

/**
 * Гостевой/OTP-lite вход клиента: телефон + имя, без пароля.
 * TODO: реальный OTP через SMS-адаптер (когда появится провайдер).
 */
export const customerSchema = z.object({
  name: z.string().min(1).max(200),
  phone: z.string().regex(/^\+?[0-9]{10,15}$/),
  email: z.string().email().max(200).optional(),
});

export type LoginDto = z.infer<typeof loginSchema>;
export type RegisterDto = z.infer<typeof registerSchema>;
export type RefreshDto = z.infer<typeof refreshSchema>;
export type CustomerDto = z.infer<typeof customerSchema>;

export interface UserResponse {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  role: string;
  tenantId: string | null;
  /** Слаг точки пользователя — фронтенд резолвит X-Tenant-Slug по нему. */
  tenantSlug: string | null;
}

export interface TokenPairResponse {
  accessToken: string;
  refreshToken: string;
  user: UserResponse;
  /** Только для register: id созданной точки. */
  tenantId?: string;
}