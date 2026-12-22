/**
 * Юнит: S5 — счётчик brute-force логина (Redis-ключи на identifier).
 * Fake-redis в памяти: инкремент/TTL/lock/сброс. Инфраструктура не нужна.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  const store = new Map<string, string>();
  const ttls = new Map<string, number>();
  return {
    store,
    ttls,
    redis: {
      exists: async (key: string) => (store.has(key) ? 1 : 0),
      incr: async (key: string) => {
        const next = Number(store.get(key) ?? '0') + 1;
        store.set(key, String(next));
        return next;
      },
      expire: async (key: string, seconds: number) => {
        ttls.set(key, seconds);
        return 1;
      },
      set: async (key: string, value: string, _mode: string, seconds: number) => {
        store.set(key, value);
        ttls.set(key, seconds);
        return 'OK';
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
  LOGIN_FAILURE_WINDOW_SECONDS,
  LOGIN_LOCK_SECONDS,
  LOGIN_MAX_FAILURES,
  clearLoginFailures,
  isLoginLocked,
  loginFailureIdentifier,
  loginFailureKey,
  loginLockKey,
  registerLoginFailure,
} from './login-bruteforce';

beforeEach(() => {
  fake.store.clear();
  fake.ttls.clear();
});

describe('loginFailureIdentifier', () => {
  it('email нормализуется (trim + lower) — регистр не обходит счётчик', () => {
    expect(loginFailureIdentifier({ email: ' Owner@Demo.LOCAL ' })).toBe('email:owner@demo.local');
  });

  it('phone — только цифры (пробелы/скобки не плодят ключи)', () => {
    expect(loginFailureIdentifier({ phone: '+7 (900) 123-45-67' })).toBe('phone:79001234567');
  });
});

describe('registerLoginFailure / isLoginLocked', () => {
  it('до лимита — не locked; счётчик растёт, TTL окна ставится один раз', async () => {
    const id = loginFailureIdentifier({ email: 'a@b.c' });
    for (let i = 1; i < LOGIN_MAX_FAILURES; i += 1) {
      const result = await registerLoginFailure(id);
      expect(result).toEqual({ failures: i, locked: false });
    }
    expect(fake.store.get(loginFailureKey(id))).toBe(String(LOGIN_MAX_FAILURES - 1));
    expect(fake.ttls.get(loginFailureKey(id))).toBe(LOGIN_FAILURE_WINDOW_SECONDS);
    expect(await isLoginLocked(id)).toBe(false);
  });

  it('достигли лимита — lock ставится (TTL 15 мин), счётчик сбрасывается', async () => {
    const id = loginFailureIdentifier({ email: 'a@b.c' });
    let last;
    for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) {
      last = await registerLoginFailure(id);
    }
    expect(last).toEqual({ failures: LOGIN_MAX_FAILURES, locked: true, lockedForSeconds: LOGIN_LOCK_SECONDS });
    expect(await isLoginLocked(id)).toBe(true);
    expect(fake.ttls.get(loginLockKey(id))).toBe(LOGIN_LOCK_SECONDS);
    // Счётчик неудач сброшен — после разблокировки накопление заново с нуля.
    expect(fake.store.has(loginFailureKey(id))).toBe(false);
  });

  it('ключинеймспейс login:bruteforce: — чужие ключи не пересекаются', async () => {
    await registerLoginFailure(loginFailureIdentifier({ email: 'x@y.z' }));
    expect([...fake.store.keys(), ...fake.ttls.keys()].every((k) => k.startsWith('login:bruteforce:'))).toBe(true);
  });
});

describe('clearLoginFailures', () => {
  it('успешный вход сбрасывает счётчик, lock не трогает', async () => {
    const id = loginFailureIdentifier({ phone: '79001234567' });
    await registerLoginFailure(id);
    await registerLoginFailure(id);
    await clearLoginFailures(id);
    expect(fake.store.has(loginFailureKey(id))).toBe(false);

    // Lock остаётся даже после clear (его снимает только TTL).
    for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) await registerLoginFailure(id);
    expect(await isLoginLocked(id)).toBe(true);
    await clearLoginFailures(id);
    expect(await isLoginLocked(id)).toBe(true);
  });
});
