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

  it('S15: подмененные параметры → false (без зависания и выброса Node)', async () => {
    const salt = 'ab'.repeat(16);
    const key = 'cd'.repeat(32);
    // N=2^30 (гигабайты памяти) — отсечено пределом N≤2^20 и memory-guard'ом.
    expect(await verifyPassword('x', `scrypt$1073741824$8$1$${salt}$${key}`)).toBe(false);
    // r > 16, p > 4 — за пределами клампов.
    expect(await verifyPassword('x', `scrypt$32768$64$1$${salt}$${key}`)).toBe(false);
    expect(await verifyPassword('x', `scrypt$32768$8$8$${salt}$${key}`)).toBe(false);
    // NaN-параметры и N не степень двойки / N=0 — fail-closed, без выброса.
    expect(await verifyPassword('x', `scrypt$abc$8$1$${salt}$${key}`)).toBe(false);
    expect(await verifyPassword('x', `scrypt$32767$8$1$${salt}$${key}`)).toBe(false);
    expect(await verifyPassword('x', `scrypt$0$8$1$${salt}$${key}`)).toBe(false);
    // Валидные параметры, но чужой ключ — обычный false (клампы не мешают).
    expect(await verifyPassword('x', `scrypt$32768$8$1$${salt}$${key}`)).toBe(false);
  });

  it('S15: canonical-хеш (32768/8/1) проверяется штатно после клампов', async () => {
    const hash = await hashPassword('Secret123!');
    expect(await verifyPassword('Secret123!', hash)).toBe(true);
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
