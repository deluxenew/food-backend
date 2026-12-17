import { SetMetadata } from '@nestjs/common';

export const PUBLIC_KEY = 'auth:public';
export const OPTIONAL_AUTH_KEY = 'auth:optional';

/** Payload access-JWT (подписывается TokensService). */
export interface JwtPayloadShape {
  sub: string;
  role: string;
  tenantId: string | null;
  email: string | null;
  /**
   * A3: аккаунт с паролем (passwordHash != null при выдаче). Гостевые и
   * старые токены claim'а не имеют → false; email-proof владения заказом
   * (realtime /client) срабатывает только при emailVerified === true.
   */
  emailVerified?: boolean;
  /**
   * O2: id refresh-семьи текущей сессии. Нужен, чтобы при смене/установке
   * пароля гасить ЧУЖИЕ семьи, сохраняя текущую. Старые токены без claim'а
   * обрабатываются безопасным фолбэком (отзыв всех сессий).
   */
  familyId?: string;
  iat?: number;
  exp?: number;
}

/** Маркер: роут/контроллер доступен без JWT. */
export const Public = (): ReturnType<typeof SetMetadata> => SetMetadata(PUBLIC_KEY, true);

/**
 * Маркер: JWT опционален. Без токена роут доступен анонимно;
 * с валидным токеном пользователь попадает в request context.
 * Для роутов с смешанным доступом (гость по token=, персонал по JWT).
 */
export const OptionalAuth = (): ReturnType<typeof SetMetadata> => SetMetadata(OPTIONAL_AUTH_KEY, true);