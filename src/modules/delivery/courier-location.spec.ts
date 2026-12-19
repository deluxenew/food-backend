/** Юнит: R1.1c — правила публикации живой геопозиции курьера. */
import { describe, expect, it } from 'vitest';
import { assertCanTrack, isValidCoordinate } from './courier-location';

describe('isValidCoordinate (R1.1c)', () => {
  it('градусы в диапазоне — валидны', () => {
    expect(isValidCoordinate(55.75, 37.6)).toBe(true);
  });

  it('NaN и вне диапазона — нет', () => {
    expect(isValidCoordinate(Number.NaN, 0)).toBe(false);
    expect(isValidCoordinate(91, 0)).toBe(false);
    expect(isValidCoordinate(0, 181)).toBe(false);
  });
});

describe('assertCanTrack (R1.1c)', () => {
  it('владелец активного назначения — проходит', () => {
    expect(() => assertCanTrack({ status: 'ASSIGNED', courierId: 'c1', callerCourierId: 'c1' })).not.toThrow();
    expect(() => assertCanTrack({ status: 'DELIVERING', courierId: 'c1', callerCourierId: 'c1' })).not.toThrow();
  });

  it('чужое назначение — 404, терминальный статус — 409', () => {
    try {
      assertCanTrack({ status: 'ASSIGNED', courierId: 'c2', callerCourierId: 'c1' });
      throw new Error('ожидался отказ');
    } catch (error) {
      expect((error as { code?: string }).code).toBe('NOT_FOUND');
    }
    try {
      assertCanTrack({ status: 'DELIVERED', courierId: 'c1', callerCourierId: 'c1' });
      throw new Error('ожидался отказ');
    } catch (error) {
      expect((error as { code?: string }).code).toBe('ORDER_INVALID_TRANSITION');
    }
  });
});
