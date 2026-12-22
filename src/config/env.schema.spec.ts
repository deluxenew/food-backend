/**
 * Юнит: env-схема — S2 fail-fast для production-платежей и S9-гейт JWT-секрета.
 * MOCK_PAYMENTS=true и слабый PAYMENTS_WEBHOOK_SECRET в production запрещены;
 * JWT_ACCESS_SECRET в production — ≥32 символов, не плейсхолдер;
 * в development/test дефолты остаются рабочими.
 */
import { describe, expect, it } from 'vitest';
import { validateEnv } from './env.schema';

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