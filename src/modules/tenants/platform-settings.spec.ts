/**
 * B-SA3 unit: реестр zod-схем значений настроек, формат ключа и парсер цен
 * тарифов (DEFAULT_PLAN_PRICES/parsePlanPrices — чистый модуль).
 * Поведенческие инварианты (upsert/аудит/404/422, fallback при отсутствующей
 * настройке, цены в changePlan/ensureSubscription) покрыты e2e
 * test/e2e/platform-settings.e2e-spec.ts на реальной БД.
 */
import { describe, expect, it } from 'vitest';
import { SETTING_VALUE_SCHEMAS, settingKeySchema, settingValueBodySchema } from './dto/platform-settings.dto';
import { DEFAULT_PLAN_PRICES, parsePlanPrices } from './platform-settings-prices';

describe('B-SA3: глобальные настройки платформы', () => {
  it('ключ настройки: формат и длина (1–64, латиница/цифры/точка/дефис/подчёркивание)', () => {
    expect(settingKeySchema.safeParse('billing.currency').success).toBe(true);
    expect(settingKeySchema.safeParse('feature_flags').success).toBe(true);
    expect(settingKeySchema.safeParse('a.b_c-d').success).toBe(true);
    expect(settingKeySchema.safeParse('').success).toBe(false);
    expect(settingKeySchema.safeParse('-leading').success).toBe(false);
    expect(settingKeySchema.safeParse('bad.key!').success).toBe(false);
    expect(settingKeySchema.safeParse('a'.repeat(65)).success).toBe(false);
  });

  it('тело PATCH: { value } — тип значения проверяет реестр (сервис)', () => {
    expect(settingValueBodySchema.safeParse({ value: 'RUB' }).success).toBe(true);
    expect(settingValueBodySchema.safeParse({ value: { FREE: 0 } }).success).toBe(true);
    expect(settingValueBodySchema.safeParse({ value: null }).success).toBe(true);
  });

  it('реестр: три типа настроек; произвольные ключи не принимаются', () => {
    expect(Object.keys(SETTING_VALUE_SCHEMAS).sort()).toEqual(['billing.currency', 'billing.plans', 'feature_flags']);
  });

  it('billing.currency: ISO-4217 — три заглавные буквы', () => {
    expect(SETTING_VALUE_SCHEMAS['billing.currency'].safeParse('RUB').success).toBe(true);
    expect(SETTING_VALUE_SCHEMAS['billing.currency'].safeParse('rub').success).toBe(false);
    expect(SETTING_VALUE_SCHEMAS['billing.currency'].safeParse('RUB1').success).toBe(false);
    expect(SETTING_VALUE_SCHEMAS['billing.currency'].safeParse(123).success).toBe(false);
  });

  it('billing.plans: полный map четырёх тарифов (целые ≥ 0), лишние ключи отклоняются', () => {
    const plans = { FREE: 0, BASIC: 99000, BUSINESS: 249000, PREMIUM: 499000 };
    expect(SETTING_VALUE_SCHEMAS['billing.plans'].safeParse(plans).success).toBe(true);
    expect(SETTING_VALUE_SCHEMAS['billing.plans'].safeParse({ ...plans, BASIC: -1 }).success).toBe(false);
    expect(SETTING_VALUE_SCHEMAS['billing.plans'].safeParse({ ...plans, FREE: 99.5 }).success).toBe(false);
    expect(SETTING_VALUE_SCHEMAS['billing.plans'].safeParse({ BASIC: 1, BUSINESS: 2, PREMIUM: 3 }).success).toBe(false);
    expect(SETTING_VALUE_SCHEMAS['billing.plans'].safeParse({ ...plans, ENTERPRISE: 1 }).success).toBe(false);
  });

  it('feature_flags: record<string, boolean>', () => {
    expect(SETTING_VALUE_SCHEMAS['feature_flags'].safeParse({}).success).toBe(true);
    expect(SETTING_VALUE_SCHEMAS['feature_flags'].safeParse({ new_flag: true }).success).toBe(true);
    expect(SETTING_VALUE_SCHEMAS['feature_flags'].safeParse({ flag: 'yes' }).success).toBe(false);
    expect(SETTING_VALUE_SCHEMAS['feature_flags'].safeParse({ flag: 1 }).success).toBe(false);
  });

  it('parsePlanPrices: валидный map — копия; повреждённое значение — null', () => {
    const plans = { FREE: 0, BASIC: 99000, BUSINESS: 249000, PREMIUM: 499000 };
    expect(parsePlanPrices(plans)).toEqual(plans);
    expect(parsePlanPrices(null)).toBeNull();
    expect(parsePlanPrices('nope')).toBeNull();
    expect(parsePlanPrices([1, 2])).toBeNull();
    expect(parsePlanPrices({ FREE: 0 })).toBeNull();
    expect(parsePlanPrices({ ...plans, BUSINESS: -1 })).toBeNull();
    expect(parsePlanPrices({ ...plans, FREE: 1.5 })).toBeNull();
  });

  it('DEFAULT_PLAN_PRICES: встроенный fallback (= сид миграции 006)', () => {
    expect(DEFAULT_PLAN_PRICES).toEqual({ FREE: 0, BASIC: 99_000, BUSINESS: 249_000, PREMIUM: 499_000 });
  });
});