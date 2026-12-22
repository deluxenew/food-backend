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

/**
 * S3: refresh-токен по умолчанию приходит в httpOnly-cookie `refresh_token`.
 * Поле в теле — легаси-фолбэк для не-браузерных клиентов (опционально);
 * браузерный фронтенд его больше не отправляет. Тело запроса может
 * отсутствовать вовсе (fetch POST без body) — .default({}) страхует.
 */
export const refreshSchema = z
  .object({
    refreshToken: z.string().min(32).max(200).optional(),
  })
  .default({});

/**
 * Гостевой/OTP-lite вход клиента: телефон + имя, без пароля.
 * TODO: реальный OTP через SMS-адаптер (когда появится провайдер).
 */
export const customerSchema = z.object({
  name: z.string().min(1).max(200),
  phone: z.string().regex(/^\+?[0-9]{10,15}$/),
  email: z.string().email().max(200).optional(),
});

/**
 * Регистрация клиента витрины паролем: email + телефон образуют связку
 * (вход по любому из них), пароль — для входа и восстановления через почту.
 */
export const customerRegisterSchema = z.object({
  name: z.string().min(1).max(200),
  email: z.string().email().max(200),
  phone: z.string().regex(/^\+?[0-9]{10,15}$/),
  password: z.string().min(8, 'Пароль минимум 8 символов').max(200),
});

/** Запрос сброса пароля: email или телефон (определяется по «@»). */
export const passwordRequestSchema = z.object({
  identifier: z.string().min(1, 'Укажите email или телефон').max(200),
});

/** Сброс пароля по токену из письма. */
export const passwordResetSchema = z.object({
  token: z.string().min(32, 'Некорректный токен').max(200),
  password: z.string().min(8, 'Пароль минимум 8 символов').max(200),
});

/**
 * O2: смена пароля парольного аккаунта (сверка текущего scrypt-хеша) и
 * установка пароля passwordless-гостем (только passwordHash == null).
 * Минимальная длина — 8 символов (как при регистрации/сбросе).
 */
export const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1, 'Укажите текущий пароль').max(200),
  newPassword: z.string().min(8, 'Пароль минимум 8 символов').max(200),
});

export const passwordSetSchema = z.object({
  newPassword: z.string().min(8, 'Пароль минимум 8 символов').max(200),
});

/**
 * R1.2b: запрос OTP-кода {identifier, tenant?, email?} — tenant резолвится также из ?tenant=.
 * S1: email учитывается ТОЛЬКО если аккаунт по identifier не найден (новый гость);
 * для существующего аккаунта код уходит исключительно на его каналы
 * (привязанный Telegram, иначе email аккаунта).
 */
export const otpRequestSchema = z.object({
  identifier: z.string().min(1, 'Укажите телефон или email').max(200),
  tenant: z.string().regex(/^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/, 'tenant: slug точки').optional(),
  email: z.string().email().max(200).optional(),
});

/**
 * R1.2b: проверка OTP-кода {identifier, code, tenant?, name?, email?}.
 * S1: email — подсказка identity ТОЛЬКО для нового гостя; у существующего
 * аккаунта email берётся исключительно из аккаунта.
 */
export const otpVerifySchema = z.object({
  identifier: z.string().min(1, 'Укажите телефон или email').max(200),
  code: z.string().regex(/^\d{6}$/, 'Код — 6 цифр'),
  tenant: z.string().regex(/^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/, 'tenant: slug точки').optional(),
  name: z.string().min(1).max(200).optional(),
  email: z.string().email().max(200).optional(),
});

/**
 * Обновление собственного профиля (PATCH /auth/me, B1): белый список
 * name/email/phone (unknown-поля zodPipe strip'ит — role/tenantId не проходят).
 * currentPassword — гейт: обязателен при смене email/phone у аккаунта С паролем
 * (проверка в AuthService.updateProfile, не здесь). Минимум одно поле — иначе 422.
 */
export const profileUpdateSchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    email: z.string().email().max(200).optional(),
    phone: z.string().regex(/^\+?[0-9]{10,15}$/).optional(),
    currentPassword: z.string().min(1).max(200).optional(),
  })
  .refine((v) => v.name || v.email || v.phone, { message: 'Нечего обновлять' });

export type LoginDto = z.infer<typeof loginSchema>;
export type RegisterDto = z.infer<typeof registerSchema>;
export type RefreshDto = z.infer<typeof refreshSchema>;
export type CustomerDto = z.infer<typeof customerSchema>;
export type CustomerRegisterDto = z.infer<typeof customerRegisterSchema>;
export type PasswordRequestDto = z.infer<typeof passwordRequestSchema>;
export type PasswordResetDto = z.infer<typeof passwordResetSchema>;
export type ProfileUpdateDto = z.infer<typeof profileUpdateSchema>;
export type PasswordChangeDto = z.infer<typeof passwordChangeSchema>;
export type PasswordSetDto = z.infer<typeof passwordSetSchema>;
export type OtpRequestDto = z.infer<typeof otpRequestSchema>;
export type OtpVerifyDto = z.infer<typeof otpVerifySchema>;

export interface UserResponse {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  role: string;
  tenantId: string | null;
  /** Слаг точки пользователя — фронтенд резолвит X-Tenant-Slug по нему. */
  tenantSlug: string | null;
  /**
   * У аккаунта есть пароль (B1). Хеш НЕ отдаётся; флаг нужен клиенту,
   * чтобы знать про гейт currentPassword при смене email/phone
   * и показывать форму сброса пароля passwordless-гостям.
   */
  hasPassword: boolean;
  /**
   * URL аватара (O1): /uploads/avatars/<userId>.<ext> (статика вне /api,
   * CORP cross-origin). null — аватар не загружен (фронтенд рисует
   * fallback по инициалам).
   */
  avatarUrl: string | null;
}

export interface TokenPairResponse {
  accessToken: string;
  refreshToken: string;
  user: UserResponse;
  /** Только для register: id созданной точки. */
  tenantId?: string;
}