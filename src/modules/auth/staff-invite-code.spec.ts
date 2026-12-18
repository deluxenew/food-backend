/** Юнит: R1.3a — хелперы кода инвайта (hash/verify, формат). */
import { describe, expect, it } from 'vitest';
import { generateInviteCode, hashInviteCode, verifyInviteHash, STAFF_INVITE_TTL_MS } from './staff-invite-code';

describe('staff invite code (R1.3a)', () => {
  it('код base64url, хеш 64 hex, детерминирован по соли', () => {
    const code = generateInviteCode();
    expect(code).toMatch(/^[A-Za-z0-9_-]+$/);
    const hash = hashInviteCode(code, 'salt-1');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashInviteCode(code, 'salt-1')).toBe(hash);
    expect(hashInviteCode(code, 'salt-2')).not.toBe(hash);
  });

  it('verify constant-time: верный/неверный код/мусорный хеш', () => {
    const hash = hashInviteCode('abc', 'salt');
    expect(verifyInviteHash('abc', 'salt', hash)).toBe(true);
    expect(verifyInviteHash('abd', 'salt', hash)).toBe(false);
    expect(verifyInviteHash('abc', 'salt', 'zz')).toBe(false);
  });

  it('TTL инвайта — 7 дней', () => {
    expect(STAFF_INVITE_TTL_MS).toBe(7 * 86_400_000);
  });
});
