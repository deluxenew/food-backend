/**
 * Юнит: scrypt-хеши пароля (common/security/password).
 * S5: формат dummy-хеша (уравнение времени для неизвестных аккаунтов).
 */
import { describe, expect, it } from 'vitest';
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from './password';

describe('hashPassword / verifyPassword', () => {
  it('round-trip: верный пароль — true, неверный — false', async () => {
    const hash = await hashPassword('Secret123!');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('Secret123!', hash)).toBe(true);
    expect(await verifyPassword('secret123!', hash)).toBe(false);
  });

  it('мусорный stored-хеш → false (без выброса)', async () => {
    expect(await verifyPassword('x', 'not-a-hash')).toBe(false);
    expect(await verifyPassword('x', 'bcrypt$1$2$3$4$5')).toBe(false);
  });
});

describe('S5: DUMMY_PASSWORD_HASH', () => {
  it('формат валиден (scrypt$N$r$p$salt$key) и пароль никогда не совпадает', async () => {
    const parts = DUMMY_PASSWORD_HASH.split('$');
    expect(parts).toHaveLength(6);
    expect(parts[0]).toBe('scrypt');
    expect(Number(parts[1])).toBeGreaterThan(0); // N
    expect(Number(parts[2])).toBeGreaterThan(0); // r
    expect(Number(parts[3])).toBeGreaterThan(0); // p
    expect(parts[4]).toMatch(/^[0-9a-f]+$/); // соль hex
    expect(parts[5]).toMatch(/^[0-9a-f]+$/); // ключ hex
    expect(await verifyPassword('ChangeMe123!', DUMMY_PASSWORD_HASH)).toBe(false);
    expect(await verifyPassword('', DUMMY_PASSWORD_HASH)).toBe(false);
  });
});
