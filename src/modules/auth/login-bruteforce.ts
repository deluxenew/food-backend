import { redis } from '../../database/redis';

/**
 * S5: brute-force-защита логина — счётчик неудачных попыток на identifier
 * (email/phone) в Redis. 5 неудач за окно → блокировка identifier на 15 минут
 * (все попытки, даже с верным паролем → 429 RATE_LIMITED). Успешный вход
 * сбрасывает счётчик. Ключи по identifier, а не по IP: IP-троттлинг
 * (@Throttle 10/мин на роуте) страхует от распределённого перебора,
 * счётчик здесь — от целенаправленного подбора пароля конкретного аккаунта.
 *
 * NOTE: неудача для неизвестного identifier тоже считается (иначе поведение
 * «несуществующий/существующий» различалось бы — оракул перебора). Побочный
 * эффект: злоумышленник может намеренно заблокировать чужой identifier на
 * 15 минут — осознанный компромисс per-account lockout (счётчик TTL 15 мин,
 * владелец может подождать или сбросить пароль).
 */

export const LOGIN_MAX_FAILURES = 5;
/** TTL счётчика неудач (окно накопления) — равен времени блокировки. */
export const LOGIN_FAILURE_WINDOW_SECONDS = 900;
/** Длительность блокировки identifier после LOGIN_MAX_FAILURES (15 минут). */
export const LOGIN_LOCK_SECONDS = 900;

const FAIL_KEY_PREFIX = 'login:bruteforce:fail:';
const LOCK_KEY_PREFIX = 'login:bruteforce:lock:';

/** Ключ-identifier для счётчика: email нормализуется (trim+lower), phone — только цифры. */
export function loginFailureIdentifier(dto: { email?: string; phone?: string }): string {
  return dto.email
    ? `email:${dto.email.trim().toLowerCase()}`
    : `phone:${(dto.phone ?? '').replace(/\D/g, '')}`;
}

export function loginFailureKey(identifier: string): string {
  return FAIL_KEY_PREFIX + identifier;
}

export function loginLockKey(identifier: string): string {
  return LOCK_KEY_PREFIX + identifier;
}

/** Identifier заблокирован (было >= LOGIN_MAX_FAILURES неудач recently)? */
export async function isLoginLocked(identifier: string): Promise<boolean> {
  return (await redis.exists(loginLockKey(identifier))) === 1;
}

export interface LoginFailureResult {
  failures: number;
  locked: boolean;
  /** Секунд до разблокировки (только если locked). */
  lockedForSeconds?: number;
}

/**
 * Registered one failure. При достижении лимита ставит lock и сбрасывает
 * счётчик (после разблокировки накопление начинается заново).
 */
export async function registerLoginFailure(identifier: string): Promise<LoginFailureResult> {
  const key = loginFailureKey(identifier);
  const failures = await redis.incr(key);
  if (failures === 1) {
    await redis.expire(key, LOGIN_FAILURE_WINDOW_SECONDS);
  }
  if (failures >= LOGIN_MAX_FAILURES) {
    await redis.set(loginLockKey(identifier), '1', 'EX', LOGIN_LOCK_SECONDS);
    await redis.del(key);
    return { failures, locked: true, lockedForSeconds: LOGIN_LOCK_SECONDS };
  }
  return { failures, locked: false };
}

/** Успешная аутентификация — счётчик неудач сбрасывается (lock не трогаем). */
export async function clearLoginFailures(identifier: string): Promise<void> {
  await redis.del(loginFailureKey(identifier));
}
