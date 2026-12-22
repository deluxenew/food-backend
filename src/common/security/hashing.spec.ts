/**
 * Юнит: sha256-хелперы (common/security/hashing).
 * S15: hexEquals — constant-time сравнение дайджестов.
 */
import { describe, expect, it } from 'vitest';
import { hexEquals, sha256Hex } from './hashing';

describe('sha256Hex', () => {
  it('детерминированный hex-дайджест фиксированной длины', () => {
    expect(sha256Hex('token')).toBe(sha256Hex('token'));
    expect(sha256Hex('token')).toHaveLength(64);
    expect(sha256Hex('token')).not.toBe(sha256Hex('other'));
  });
});

describe('hexEquals (S15)', () => {
  it('совпадающие дайджесты → true, разные → false', () => {
    const a = sha256Hex('guest-token');
    expect(hexEquals(a, a)).toBe(true);
    expect(hexEquals(sha256Hex('guest-token'), sha256Hex('guest-token'))).toBe(true);
    expect(hexEquals(a, sha256Hex('other-token'))).toBe(false);
  });

  it('разные длины → false (без выброса timingSafeEqual)', () => {
    const a = sha256Hex('guest-token');
    expect(hexEquals(a, a.slice(0, 63))).toBe(false);
    expect(hexEquals('', a)).toBe(false);
    expect(hexEquals('', '')).toBe(true);
  });
});
