/**
 * Юнит: S13 — агрегированный счётчик неудачных OTP-проверок (Redis на identifier).
 * Fake-redis в памяти (образец login-bruteforce.spec). Инфраструктура не нужна.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  const store = new Map<string, string>();
  const ttls = new Map<string, number>();
  return {
    store,
    ttls,
    redis: {
      get: async (key: string) => store.get(key) ?? null,
      incr: async (key: string) => {
        const next = Number(store.get(key) ?? '0') + 1;
        store.set(key, String(next));
        return next;
      },
      expire: async (key: string, seconds: number) => {
        ttls.set(key, seconds);
        return 1;
      },
      del: async (...keys: string[]) => {
        let removed = 0;
        for (const key of keys) {
          if (store.delete(key)) removed += 1;
          ttls.delete(key);
        }
        return removed;
      },
    },
  };
});

vi.mock('../../database/redis', () => ({ redis: fake.redis }));

import {
  OTP_VERIFY_MAX_FAILURES,
  OTP_VERIFY_WINDOW_SECONDS,
  clearOtpVerifyFailures,
  isOtpVerifyLimited,
  otpVerifyFailKey,
  registerOtpVerifyFailure,
} from './otp-verify-limit';

beforeEach(() => {
  fake.store.clear();
  fake.ttls.clear();
});

describe('registerOtpVerifyFailure', () => {
  it('счётчик растёт; TTL окна ставится один раз (первая неудача)', async () => {
    const id = 'phone:79001234567';
    expect(await registerOtpVerifyFailure(id)).toBe(1);
    expect(await registerOtpVerifyFailure(id)).toBe(2);
    expect(fake.store.get(otpVerifyFailKey(id))).toBe('2');
    expect(fake.ttls.get(otpVerifyFailKey(id))).toBe(OTP_VERIFY_WINDOW_SECONDS);
  });

  it('ключинеймспейс otp:verify-fail: — чужие ключи не пересекаются', async () => {
    await registerOtpVerifyFailure('email:a@b.c');
    expect([...fake.store.keys(), ...fake.ttls.keys()].every((k) => k.startsWith('otp:verify-fail:'))).toBe(true);
  });
});

describe('isOtpVerifyLimited', () => {
  it('до лимита — не ограничен', async () => {
    const id = 'phone:79001234567';
    for (let i = 0; i < OTP_VERIFY_MAX_FAILURES - 1; i++) {
      await registerOtpVerifyFailure(id);
    }
    expect(await isOtpVerifyLimited(id)).toBe(false);
  });

  it('достигли лимита — ограничен (даже для нового кода)', async () => {
    const id = 'phone:79001234567';
    for (let i = 0; i < OTP_VERIFY_MAX_FAILURES; i++) {
      await registerOtpVerifyFailure(id);
    }
    expect(await isOtpVerifyLimited(id)).toBe(true);
  });

  it('нет счётчика — не ограничен', async () => {
    expect(await isOtpVerifyLimited('phone:79999999999')).toBe(false);
  });
});

describe('clearOtpVerifyFailures', () => {
  it('успешная проверка сбрасывает счётчик', async () => {
    const id = 'phone:79001234567';
    for (let i = 0; i < OTP_VERIFY_MAX_FAILURES; i++) {
      await registerOtpVerifyFailure(id);
    }
    expect(await isOtpVerifyLimited(id)).toBe(true);
    await clearOtpVerifyFailures(id);
    expect(await isOtpVerifyLimited(id)).toBe(false);
  });
});