/**
 * B-SA3: цены тарифов платформы — встроенный fallback и парсер значения
 * настройки billing.plans. Чистый модуль (без DI/соединения): используется
 * PlatformSettingsService (getPlanPrices с fallback), consumers
 * (changePlan/ensureSubscription) и CLI-скриптом tenant:create.
 */

/** Встроенные цены тарифов (копейки/месяц) — зеркалиют сид миграции 006. */
export const DEFAULT_PLAN_PRICES: Record<string, number> = {
  FREE: 0,
  BASIC: 99_000,
  BUSINESS: 249_000,
  PREMIUM: 499_000,
};

const PLAN_KEYS = ['FREE', 'BASIC', 'BUSINESS', 'PREMIUM'] as const;

/**
 * Разбор значения настройки billing.plans: полный map четырёх тарифов
 * (целые копейки ≥ 0; лишние ключи игнорируются). Возвращает null, если
 * значение отсутствует или повреждено — потребитель уходит на fallback.
 */
export function parsePlanPrices(value: unknown): Record<string, number> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const out: Record<string, number> = {};
  for (const key of PLAN_KEYS) {
    const v = record[key];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return null;
    out[key] = v;
  }
  return out;
}