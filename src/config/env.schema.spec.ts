/**
 * Юнит: env-схема — S2 fail-fast для production-платежей и S9-гейт JWT-секрета.
 * MOCK_PAYMENTS=true и слабый PAYMENTS_WEBHOOK_SECRET в production запрещены;
 * JWT_ACCESS_SECRET в production — ≥32 символов, не плейсхолдер;
 * в development/test дефолты остаются рабочими.
 */
import { describe, expect, it } from 'vitest';
import { parseAccessTtlSeconds, parseTrustProxy, resolveSwaggerEnabled, validateEnv } from './env.schema';

const BASE = {
  DATABASE_URL: 'postgres://x@localhost:5432/x',
  REDIS_URL: 'redis://localhost:6379',
  JWT_ACCESS_SECRET: 'unit-test-jwt-secret-0123456789abcdef01234567',
};

const PROD_PAYMENTS_OK = { MOCK_PAYMENTS: 'false', PAYMENTS_WEBHOOK_SECRET: 'z8K1pQ4rT7wY2eN9cB5vX3mZ6hJ0kL1' };

describe('validateEnv (S2: production-гейт платежей)', () => {
  it('production + дефолтные платежи → падение (MOCK_PAYMENTS + dev-secret)', () => {
    expect(() => validateEnv({ ...BASE, NODE_ENV: 'production' })).toThrowError(/MOCK_PAYMENTS/);
  });

  it('production + MOCK_PAYMENTS=false + короткий секрет → падение по секрету', () => {
    expect(() => validateEnv({ ...BASE, NODE_ENV: 'production', ...PROD_PAYMENTS_OK, PAYMENTS_WEBHOOK_SECRET: 'short' })).toThrowError(
      /PAYMENTS_WEBHOOK_SECRET/,
    );
  });

  it('production + явный сильный секрет → ОК', () => {
    const env = validateEnv({ ...BASE, NODE_ENV: 'production', ...PROD_PAYMENTS_OK });
    expect(env.NODE_ENV).toBe('production');
  });

  it('development с дефолтами → ОК (удобство dev не ломается)', () => {
    const env = validateEnv({ ...BASE });
    expect(env.MOCK_PAYMENTS).toBe(true);
    expect(env.PAYMENTS_WEBHOOK_SECRET).toBe('dev-secret');
  });
});

describe('validateEnv (S9: production-гейт JWT-секрета)', () => {
  it('production + короткий JWT-секрет (<32) → падение', () => {
    expect(() =>
      validateEnv({ ...BASE, JWT_ACCESS_SECRET: 'short-jwt', NODE_ENV: 'production', ...PROD_PAYMENTS_OK }),
    ).toThrowError(/JWT_ACCESS_SECRET/);
  });

  it('production + плейсхолдер change-me (длинный) → падение', () => {
    expect(() =>
      validateEnv({
        ...BASE,
        JWT_ACCESS_SECRET: 'change-me-change-me-change-me-change-me-0123456789',
        NODE_ENV: 'production',
        ...PROD_PAYMENTS_OK,
      }),
    ).toThrowError(/JWT_ACCESS_SECRET/);
  });

  it('production + сильный JWT-секрет (≥32, без плейсхолдеров) → ОК', () => {
    const env = validateEnv({ ...BASE, NODE_ENV: 'production', ...PROD_PAYMENTS_OK });
    expect(env.JWT_ACCESS_SECRET).toBe(BASE.JWT_ACCESS_SECRET);
  });

  it('development с коротким JWT-секретом → ОК (dev-удобство)', () => {
    const env = validateEnv({ ...BASE, JWT_ACCESS_SECRET: 'dev-only-secret' });
    expect(env.JWT_ACCESS_SECRET).toBe('dev-only-secret');
  });
});

describe('resolveSwaggerEnabled (S11)', () => {
  it('production: default (пусто) → выключен; явный true → включён (opt-in)', () => {
    expect(resolveSwaggerEnabled({ NODE_ENV: 'production', SWAGGER_ENABLED: '' })).toBe(false);
    expect(resolveSwaggerEnabled({ NODE_ENV: 'production', SWAGGER_ENABLED: 'true' })).toBe(true);
    expect(resolveSwaggerEnabled({ NODE_ENV: 'production', SWAGGER_ENABLED: 'false' })).toBe(false);
  });

  it('development/test: default → включён; явный false → выключен', () => {
    expect(resolveSwaggerEnabled({ NODE_ENV: 'development', SWAGGER_ENABLED: '' })).toBe(true);
    expect(resolveSwaggerEnabled({ NODE_ENV: 'test', SWAGGER_ENABLED: '' })).toBe(true);
    expect(resolveSwaggerEnabled({ NODE_ENV: 'development', SWAGGER_ENABLED: 'false' })).toBe(false);
  });
});

describe('parseTrustProxy (S11)', () => {
  it('пусто → null (не задаём); true/false → boolean', () => {
    expect(parseTrustProxy('')).toBeNull();
    expect(parseTrustProxy('  ')).toBeNull();
    expect(parseTrustProxy('true')).toBe(true);
    expect(parseTrustProxy('false')).toBe(false);
  });

  it('число hops → целое ≥ 0', () => {
    expect(parseTrustProxy('1')).toBe(1);
    expect(parseTrustProxy('2')).toBe(2);
    expect(parseTrustProxy('0')).toBe(0);
  });

  it('мусор → throw', () => {
    expect(() => parseTrustProxy('yes')).toThrowError(/TRUST_PROXY/);
    expect(() => parseTrustProxy('-1')).toThrowError(/TRUST_PROXY/);
    expect(() => parseTrustProxy('1.5')).toThrowError(/TRUST_PROXY/);
  });

  it('validateEnv: кривой TRUST_PROXY → fail-fast при старте (любое окружение)', () => {
    expect(() => validateEnv({ ...BASE, TRUST_PROXY: 'yes' })).toThrowError(/TRUST_PROXY/);
  });
});

describe('parseAccessTtlSeconds (T14.8: expiresIn в ответах auth)', () => {
  it('дефолт backend: 15m → 900 секунд', () => {
    expect(parseAccessTtlSeconds('15m')).toBe(900);
  });

  it('суффиксы s/m/h/d и голые секунды', () => {
    expect(parseAccessTtlSeconds('30s')).toBe(30);
    expect(parseAccessTtlSeconds('900')).toBe(900);
    expect(parseAccessTtlSeconds('2h')).toBe(7200);
    expect(parseAccessTtlSeconds('1d')).toBe(86400);
    expect(parseAccessTtlSeconds(' 15m ')).toBe(900);
  });

  it('мусор/ноль → фолбэк 900 (дефолт backend; ответ auth не падает)', () => {
    expect(parseAccessTtlSeconds('')).toBe(900);
    expect(parseAccessTtlSeconds('abc')).toBe(900);
    expect(parseAccessTtlSeconds('0m')).toBe(900);
    expect(parseAccessTtlSeconds('-5')).toBe(900);
  });
});

describe('validateEnv (хранилище: STORAGE_PROVIDER)', () => {
  it('default STORAGE_PROVIDER=local → YANDEX_CLOUD_* не обязательны', () => {
    const env = validateEnv({ ...BASE });
    expect(env.STORAGE_PROVIDER).toBe('local');
    expect(env.YANDEX_CLOUD_REGION).toBe('ru-central1');
    expect(env.YANDEX_CLOUD_ENDPOINT).toBe('https://storage.yandexcloud.net');
  });

  it('yandex_cloud без ключей → падение (superRefine перечисляет отсутствующие)', () => {
    expect(() => validateEnv({ ...BASE, STORAGE_PROVIDER: 'yandex_cloud' })).toThrowError(
      /YANDEX_CLOUD_BUCKET[\s\S]*YANDEX_CLOUD_ACCESS_KEY_ID[\s\S]*YANDEX_CLOUD_SECRET_ACCESS_KEY/,
    );
  });

  it('yandex_cloud с неполным набором → падение только по недостающим', () => {
    expect(() =>
      validateEnv({ ...BASE, STORAGE_PROVIDER: 'yandex_cloud', YANDEX_CLOUD_BUCKET: 'b', YANDEX_CLOUD_ACCESS_KEY_ID: 'k' }),
    ).toThrowError(/YANDEX_CLOUD_SECRET_ACCESS_KEY/);
  });

  it('yandex_cloud с полным набором → ОК', () => {
    const env = validateEnv({
      ...BASE,
      STORAGE_PROVIDER: 'yandex_cloud',
      YANDEX_CLOUD_BUCKET: 'shawarma-platform-files',
      YANDEX_CLOUD_ACCESS_KEY_ID: 'ak',
      YANDEX_CLOUD_SECRET_ACCESS_KEY: 'sk',
    });
    expect(env.STORAGE_PROVIDER).toBe('yandex_cloud');
    expect(env.YANDEX_CLOUD_BUCKET).toBe('shawarma-platform-files');
  });
});

describe('validateEnv (фаза 5: YANDEX_CLOUD_BILLING_TOKEN)', () => {
  it('токен не задан → undefined (монитор биллинга пропускается, схема валидна)', () => {
    const env = validateEnv({ ...BASE });
    expect(env.YANDEX_CLOUD_BILLING_TOKEN).toBeUndefined();
  });

  it('токен задан при local-провайдере → проходит как есть (не обязателен)', () => {
    const env = validateEnv({ ...BASE, YANDEX_CLOUD_BILLING_TOKEN: 'billing-viewer-token' });
    expect(env.YANDEX_CLOUD_BILLING_TOKEN).toBe('billing-viewer-token');
  });

  it('yandex_cloud без billing-токена → валидна (токен НЕ в списке обязательных superRefine)', () => {
    const env = validateEnv({
      ...BASE,
      STORAGE_PROVIDER: 'yandex_cloud',
      YANDEX_CLOUD_BUCKET: 'b',
      YANDEX_CLOUD_ACCESS_KEY_ID: 'ak',
      YANDEX_CLOUD_SECRET_ACCESS_KEY: 'sk',
    });
    expect(env.YANDEX_CLOUD_BILLING_TOKEN).toBeUndefined();
  });
});