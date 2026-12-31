import { describe, expect, it } from 'vitest';
import { computePromoDiscount } from './promo-pricing';

describe('computePromoDiscount', () => {
  it('PERCENT: считает процент от subtotal', () => {
    expect(
      computePromoDiscount({
        rule: { type: 'PERCENT', value: 10 },
        subtotalKopecks: 10000,
        deliveryFeeKopecks: 2000,
      }),
    ).toBe(1000);
  });

  it('PERCENT: применяет потолок maxDiscount', () => {
    expect(
      computePromoDiscount({
        rule: { type: 'PERCENT', value: 50, maxDiscountKopecks: 1500 },
        subtotalKopecks: 10000,
        deliveryFeeKopecks: 0,
      }),
    ).toBe(1500);
  });

  it('FIXED: фиксированная скидка, но не больше subtotal', () => {
    expect(
      computePromoDiscount({
        rule: { type: 'FIXED', value: 500 },
        subtotalKopecks: 10000,
        deliveryFeeKopecks: 0,
      }),
    ).toBe(500);
    expect(
      computePromoDiscount({
        rule: { type: 'FIXED', value: 99999 },
        subtotalKopecks: 300,
        deliveryFeeKopecks: 0,
      }),
    ).toBe(300);
  });

  it('FREE_DELIVERY: скидка равна доставке и не трогает subtotal', () => {
    expect(
      computePromoDiscount({
        rule: { type: 'FREE_DELIVERY', value: 0 },
        subtotalKopecks: 10000,
        deliveryFeeKopecks: 2500,
      }),
    ).toBe(2500);
  });

  it('не возвращает отрицательную скидку', () => {
    expect(
      computePromoDiscount({
        rule: { type: 'FIXED', value: -50 },
        subtotalKopecks: 100,
        deliveryFeeKopecks: 0,
      }),
    ).toBe(0);
  });
});
