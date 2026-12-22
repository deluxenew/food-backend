/**
 * Юнит: env-схема — S2 fail-fast для production-платежей.
 * MOCK_PAYMENTS=true и слабый PAYMENTS_WEBHOOK_SECRET в production
 * запрещены; в development/test дефолты остаются рабочими.
 */
import { describe, expect, it } from 'vitest';
import { validateEnv } from './env.schema';

const BASE = {
  DATABASE_URL: 'postgres://x@localhost:5432/x',
  REDIS_URL: 'redis://localhost:6379',
  JWT_ACCESS_SECRET: 'super-secret-jwt-value',
};

describe('validateEnv (S2: production-гейт платежей)', () => {
  it('production + дефолтные платежи → падение (MOCK_PAYMENTS + dev-secret)', () => {
    expect(() => validateEnv({ ...BASE, NODE_ENV: 'production' })).toThrowError(/MOCK_PAYMENTS/);
  });

  it('production + MOCK_PAYMENTS=false + короткий секрет → падение по секрету', () => {
    expect(() =>
      validateEnv({ ...BASE, NODE_ENV: 'production', MOCK_PAYMENTS: 'false', PAYMENTS_WEBHOOK_SECRET: 'short' }),
    ).toThrowError(/PAYMENTS_WEBHOOK_SECRET/);
  });

  it('production + явный сильный секрет → ОК', () => {
    const env = validateEnv({
      ...BASE,
      NODE_ENV: 'production',
      MOCK_PAYMENTS: 'false',
      PAYMENTS_WEBHOOK_SECRET: 'z8K1pQ4rT7wY2eN9cB5vX3mZ6hJ0kL1',
    });
    expect(env.NODE_ENV).toBe('production');
  });

  it('development с дефолтами → ОК (удобство dev не ломается)', () => {
    const env = validateEnv({ ...BASE });
    expect(env.MOCK_PAYMENTS).toBe(true);
    expect(env.PAYMENTS_WEBHOOK_SECRET).toBe('dev-secret');
  });
});
