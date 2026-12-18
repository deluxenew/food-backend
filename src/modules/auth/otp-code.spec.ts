/**
 * Юнит: R1.2b — чистые хелперы OTP (генерация/хеш, выбор канала, нормализация).
 * БД-флоу (request/verify/attempts) — e2e otp-entry.
 */
import { describe, expect, it } from 'vitest';
import {
  generateOtpCode,
  hashOtpCode,
  normalizeOtpIdentifier,
  resolveOtpChannel,
  verifyOtpHash,
} from './otp-code';

describe('generateOtpCode / hash (R1.2b)', () => {
  it('код — 6 цифр; хеш детерминирован по соли, верификация constant-time', () => {
    expect(generateOtpCode()).toMatch(/^\d{6}$/);
    const hash = hashOtpCode('123456', 'salt-1');
    expect(hash).toHaveLength(64);
    expect(hashOtpCode('123456', 'salt-1')).toBe(hash);
    expect(hashOtpCode('123456', 'salt-2')).not.toBe(hash);
    expect(verifyOtpHash('123456', 'salt-1', hash)).toBe(true);
    expect(verifyOtpHash('654321', 'salt-1', hash)).toBe(false);
    expect(verifyOtpHash('123456', 'salt-1', 'zz')).toBe(false);
  });
});

describe('normalizeOtpIdentifier (R1.2b)', () => {
  it('телефон нормализуется, email — lowercase', () => {
    expect(normalizeOtpIdentifier('+7 (900) 123-45-67')).toEqual({ key: '+79001234567', isEmail: false });
    expect(normalizeOtpIdentifier('  User@Example.COM ')).toEqual({ key: 'user@example.com', isEmail: true });
  });
});

describe('resolveOtpChannel (R1.2b)', () => {
  it('telegram приоритетнее email, когда аккаунт привязан', () => {
    expect(
      resolveOtpChannel({
        identifier: '+79001112233',
        identifierIsEmail: false,
        telegramChatId: 'chat-1',
        userEmail: 'a@b.local',
      }),
    ).toEqual({ channel: 'telegram', target: 'chat-1' });
  });

  it('fallback-цепочка email: явный → аккаунта → сам identifier', () => {
    expect(
      resolveOtpChannel({
        identifier: '+79001112233',
        identifierIsEmail: false,
        telegramChatId: null,
        userEmail: 'acc@b.local',
        explicitEmail: 'New@B.local',
      }).target,
    ).toBe('new@b.local');
    expect(
      resolveOtpChannel({ identifier: '+79001112233', identifierIsEmail: false, telegramChatId: null, userEmail: 'acc@b.local' })
        .target,
    ).toBe('acc@b.local');
    expect(
      resolveOtpChannel({ identifier: 'User@B.local', identifierIsEmail: true, telegramChatId: null, userEmail: null }).target,
    ).toBe('user@b.local');
  });

  it('нет канала доставки → 422', () => {
    expect(() =>
      resolveOtpChannel({ identifier: '+79001112233', identifierIsEmail: false, telegramChatId: null, userEmail: null }),
    ).toThrowError(/email/);
  });
});
