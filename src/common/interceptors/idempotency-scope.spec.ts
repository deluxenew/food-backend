/**
 * T03 (юнит): callerScopeOf — скоуп вызывающего ключа идемпотентности.
 * Покрывает:
 *  - userId стабилен между ротациями access-токена (разные Authorization
 *    при одном userId → ОДИНАКОВЫЙ скоуп) — суть дефекта sha256(Authorization):
 *    silent refresh менял заголовок → скоуп менялся → ретрай после refresh
 *    промахивался по replay и создавал дубль заказа;
 *  - разные userId → разные скоупы (cross-replay S14 закрыт);
 *  - фолбэк S14: без userId, но с заголовком → sha256(header), 16 hex,
 *    детерминирован; разные заголовки → разные скоупы;
 *  - анонимный вызывающий → общий скоуп 'anon'.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { callerScopeOf } from './idempotency.interceptor';

describe('callerScopeOf (T03/S14)', () => {
  it('userId стабилен между ротациями access-токена (silent refresh)', () => {
    const before = callerScopeOf('user-1', 'Bearer access.jwt.AAAA');
    const after = callerScopeOf('user-1', 'Bearer access.jwt.BBBB');
    expect(before).toBe(after);
    expect(before).toBe('u:user-1');
  });

  it('userId важнее заголовка (даже невалидного/просроченного)', () => {
    expect(callerScopeOf('user-1', 'Bearer expired.token')).toBe('u:user-1');
  });

  it('разные вызывающие → разные скоупы (cross-replay закрыт)', () => {
    expect(callerScopeOf('user-1', 'Bearer a')).not.toBe(callerScopeOf('user-2', 'Bearer b'));
  });

  it('без userId — фолбэк sha256(Authorization), 16 hex, детерминирован', () => {
    const header = 'Bearer some.jwt.token';
    const expected = createHash('sha256').update(header).digest('hex').slice(0, 16);
    expect(callerScopeOf(null, header)).toBe(expected);
    expect(callerScopeOf(null, header)).toBe(callerScopeOf(null, header));
    expect(callerScopeOf(null, 'Bearer another.jwt.token')).not.toBe(expected);
    expect(callerScopeOf(undefined, header)).toBe(expected);
  });

  it('без userId и без заголовка → общий скоуп anon', () => {
    expect(callerScopeOf(null, undefined)).toBe('anon');
    expect(callerScopeOf(undefined, undefined)).toBe('anon');
  });

  it('пустой/не-строковый заголовок при отсутствии userId → anon', () => {
    expect(callerScopeOf(null, '')).toBe('anon');
    expect(callerScopeOf(null, ['Bearer multi'])).toBe('anon');
  });
});
