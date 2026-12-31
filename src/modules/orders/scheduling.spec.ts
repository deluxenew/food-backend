import { describe, expect, it } from 'vitest';
import {
  MAX_SCHEDULE_DAYS,
  parseScheduledAt,
  SchedulingError,
} from './scheduling';

const NOW = new Date('2026-12-31T12:00:00.000Z');

describe('parseScheduledAt', () => {
  it('пустое значение → null (заказ сейчас)', () => {
    expect(parseScheduledAt(null, NOW)).toBeNull();
    expect(parseScheduledAt(undefined, NOW)).toBeNull();
    expect(parseScheduledAt('', NOW)).toBeNull();
  });

  it('будущее время в окне → Date', () => {
    const d = parseScheduledAt('2026-12-31T14:00:00.000Z', NOW);
    expect(d?.toISOString()).toBe('2026-12-31T14:00:00.000Z');
  });

  it('слишком близкое время (<15 мин) → ошибка', () => {
    expect(() => parseScheduledAt('2026-12-31T12:05:00.000Z', NOW)).toThrow(SchedulingError);
  });

  it('прошлое время → ошибка', () => {
    expect(() => parseScheduledAt('2026-12-31T10:00:00.000Z', NOW)).toThrow(SchedulingError);
  });

  it(`дальше ${MAX_SCHEDULE_DAYS} дней → ошибка`, () => {
    const far = new Date(NOW.getTime() + (MAX_SCHEDULE_DAYS + 2) * 86_400_000).toISOString();
    expect(() => parseScheduledAt(far, NOW)).toThrow(SchedulingError);
  });

  it('некорректная строка → ошибка', () => {
    expect(() => parseScheduledAt('not-a-date', NOW)).toThrow(SchedulingError);
  });
});
