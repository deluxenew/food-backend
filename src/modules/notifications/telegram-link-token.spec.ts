/**
 * Юнит: R1.2a — подписанный токен привязки Telegram (HMAC, TTL) и тексты уведомлений.
 * Обработка БД (consume/link/processor) покрыта e2e telegram-link.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../database/connection', () => ({ db: {}, pool: { end: async () => {} } }));
vi.mock('../../database/with-tenant-tx', () => ({ withTenantTx: async () => undefined }));

import { signLinkToken, verifyLinkToken } from './telegram-link-token';
import { buildTelegramText } from './telegram.service';
import { MockTelegramTransport, createTelegramTransport } from './channels/telegram.transport';

const SECRET = 'test-secret-123';
const NOW = 1_700_000_000_000;
const INPUT = { uid: 'user-1', tid: 'tenant-1', role: 'TENANT_OWNER', jti: '11111111-1111-1111-1111-111111111111' };

describe('sign/verify link token (R1.2a)', () => {
  it('round-trip: payload совпадает, exp = now + TTL по умолчанию', () => {
    const { token, payload } = signLinkToken(INPUT, SECRET, { now: NOW });
    expect(payload.exp).toBe(NOW + 15 * 60_000);
    expect(verifyLinkToken(token, SECRET, NOW + 1)).toEqual(payload);
  });

  it('tampered payload и неверный секрет → отказ', () => {
    const { token } = signLinkToken(INPUT, SECRET, { now: NOW });
    const [payloadB64, signature] = token.split('.') as [string, string];
    const forgedPayload = Buffer.from(
      JSON.stringify({ ...INPUT, uid: 'attacker', tid: 'tenant-1', role: 'TENANT_OWNER', exp: NOW + 999_000, jti: INPUT.jti }),
      'utf8',
    ).toString('base64url');
    expect(() => verifyLinkToken(`${forgedPayload}.${signature}`, SECRET, NOW)).toThrowError(/недействительна/);
    expect(() => verifyLinkToken(token, 'wrong-secret', NOW)).toThrowError(/недействительна/);
    expect(payloadB64.length).toBeGreaterThan(0);
  });

  it('истёкший токен → отказ; мусор без точки → отказ', () => {
    const { token } = signLinkToken(INPUT, SECRET, { now: NOW, ttlMs: 60_000 });
    expect(verifyLinkToken(token, SECRET, NOW + 59_000).uid).toBe('user-1');
    expect(() => verifyLinkToken(token, SECRET, NOW + 61_000)).toThrowError(/недействительна/);
    expect(() => verifyLinkToken('no-dot-here', SECRET, NOW)).toThrowError(/недействительна/);
  });
});

describe('buildTelegramText (R1.2a)', () => {
  it('order.created — номер заказа', () => {
    expect(buildTelegramText('order.created', { orderNumber: 42, orderId: 'abc' })).toBe('Новый заказ №42');
  });

  it('order.status_changed — from → to', () => {
    expect(buildTelegramText('order.status_changed', { orderNumber: 7, from: 'COOKING', to: 'READY' })).toBe(
      'Заказ №7: COOKING → READY',
    );
  });
});

describe('MockTelegramTransport (R1.2a)', () => {
  it('записывает отправки без сети; factory auto без токена → mock, mock форсится', async () => {
    const mock = new MockTelegramTransport();
    await mock.send('123', 'привет');
    expect(mock.sent).toEqual([{ chatId: '123', text: 'привет' }]);
    expect(createTelegramTransport('', 'auto')).toBeInstanceOf(MockTelegramTransport);
    expect(createTelegramTransport('token', 'mock')).toBeInstanceOf(MockTelegramTransport);
  });
});
