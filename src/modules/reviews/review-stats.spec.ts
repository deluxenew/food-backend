import { describe, expect, it } from 'vitest';
import { summarizeReviews } from './review-stats';

describe('summarizeReviews', () => {
  it('считает среднее и распределение', () => {
    const s = summarizeReviews([5, 4, 5, 3]);
    expect(s.count).toBe(4);
    expect(s.average).toBe(4.3);
    expect(s.distribution[5]).toBe(2);
    expect(s.distribution[4]).toBe(1);
    expect(s.distribution[3]).toBe(1);
  });

  it('пустой список → нули', () => {
    const s = summarizeReviews([]);
    expect(s.count).toBe(0);
    expect(s.average).toBe(0);
    expect(Object.values(s.distribution).reduce((a, b) => a + b, 0)).toBe(0);
  });

  it('игнорирует значения вне 1..5', () => {
    const s = summarizeReviews([0, 6, 5]);
    expect(s.count).toBe(1);
    expect(s.distribution[5]).toBe(1);
  });
});
