import { redis } from '../../database/redis';

/**
 * S13: агрегированная защита OTP-перебора на identifier.
 *
 * Существующие лимиты: ≤3 запросов кода/мин на identifier и ≤5 попыток на КОД
 * (OTP_MAX_ATTEMPTS). Дыра: запросив новый код, атакующий обнуляет счётчик
 * попыток — 3/мин × 5 попыток = до 900 проверок/час на один identifier
 * (6-значный код при этом угадывается перебором). Здесь — агрегированный
 * счётчик НЕУДАЧНЫХ verify по identifier в Redis: 15 неудач за час → 429
 * (даже для нового кода). Успешная проверка сбрасывает счётчик.
 *
 * Ключ — нормализованный identifier (normalizeOtpIdentifier: email lower,
 * phone цифры) — регистр/формат телефона не дробят счётчик.
 */

export const OTP_VERIFY_MAX_FAILURES = 15;
/** Окно накопления неудач (1 час). */
export const OTP_VERIFY_WINDOW_SECONDS = 3600;

const FAIL_KEY_PREFIX = 'otp:verify-fail:';

export function otpVerifyFailKey(identifier: string): string {
  return FAIL_KEY_PREFIX + identifier;
}

/** Identifier исчерпал лимит неудачных проверок кода за окно? */
export async function isOtpVerifyLimited(identifier: string): Promise<boolean> {
  const count = await redis.get(otpVerifyFailKey(identifier));
  return count !== null && Number(count) >= OTP_VERIFY_MAX_FAILURES;
}

/** Зарегистрировать одну неудачу; TTL окна ставится на первой неудаче. */
export async function registerOtpVerifyFailure(identifier: string): Promise<number> {
  const key = otpVerifyFailKey(identifier);
  const failures = await redis.incr(key);
  if (failures === 1) {
    await redis.expire(key, OTP_VERIFY_WINDOW_SECONDS);
  }
  return failures;
}

/** Успешная проверка кода — счётчик неудач сбрасывается. */
export async function clearOtpVerifyFailures(identifier: string): Promise<void> {
  await redis.del(otpVerifyFailKey(identifier));
}