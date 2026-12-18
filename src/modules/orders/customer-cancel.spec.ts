/** Юнит: R1.5a — правила отмены клиентом (окно, статусы, причина, версия). */
import { describe, expect, it } from 'vitest';
import { CANCEL_WINDOW_DEFAULT_MIN, assertCancellable, cancelWindowMin } from './customer-cancel';

const NOW = new Date('2026-12-18T12:00:00.000Z');
const base = { status: 'CREATED' as const, createdAt: new Date(NOW.getTime() - 60_000), reason: 'Передумал', currentVersion: 1 };

describe('cancelWindowMin (R1.5a)', () => {
  it('дефолт 5 минут при мусорных данных и валидное значение из jsonb', () => {
    expect(cancelWindowMin(null)).toBe(CANCEL_WINDOW_DEFAULT_MIN);
    expect(cancelWindowMin({ cancelWindowMin: '10' })).toBe(CANCEL_WINDOW_DEFAULT_MIN);
    expect(cancelWindowMin({ cancelWindowMin: 0 })).toBe(0);
    expect(cancelWindowMin({ cancelWindowMin: 15 })).toBe(15);
  });
});

describe('assertCancellable (R1.5a)', () => {
  it('CREATED/CONFIRMED в окне — проходит', () => {
    expect(() => assertCancellable({ ...base, status: 'CONFIRMED' }, 5, NOW)).not.toThrow();
  });

  it('COOKING и далее — 409 ORDER_INVALID_TRANSITION', () => {
    try {
      assertCancellable({ ...base, status: 'COOKING' }, 5, NOW);
      throw new Error('ожидался отказ');
    } catch (error) {
      expect((error as { code?: string }).code).toBe('ORDER_INVALID_TRANSITION');
    }
  });

  it('окно истекло — 409', () => {
    try {
      assertCancellable({ ...base, createdAt: new Date(NOW.getTime() - 6 * 60_000) }, 5, NOW);
      throw new Error('ожидался отказ');
    } catch (error) {
      expect((error as { code?: string }).code).toBe('ORDER_INVALID_TRANSITION');
    }
  });

  it('пустая причина/слишком длинная — 422; несовпадение версии — 409', () => {
    expect(() => assertCancellable({ ...base, reason: '   ' }, 5, NOW)).toThrowError(/Причина отмены/);
    expect(() => assertCancellable({ ...base, reason: 'x'.repeat(201) }, 5, NOW)).toThrowError(/Причина отмены/);
    try {
      assertCancellable({ ...base, version: 2 }, 5, NOW);
      throw new Error('ожидался отказ');
    } catch (error) {
      expect((error as { code?: string }).code).toBe('ORDER_VERSION_CONFLICT');
    }
  });
});
