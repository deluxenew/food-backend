import { describe, expect, it } from 'vitest';
import { calculatePricing } from './pricing.service';

describe('pricing', () => {
  it('считает subtotal без доставки', () => {
    const result = calculatePricing(
      [
        { quantity: 2, unitPriceKopecks: 25000, modifiersDeltaKopecks: 0 },
        { quantity: 1, unitPriceKopecks: 10000, modifiersDeltaKopecks: 5000 },
      ],
      'TAKEAWAY',
      null,
    );
    expect(result.subtotalKopecks).toBe(2 * 25000 + 1 * 15000);
    expect(result.deliveryFeeKopecks).toBe(0);
    expect(result.totalKopecks).toBe(result.subtotalKopecks);
  });

  it('учитывает дельты модификаторов', () => {
    const result = calculatePricing(
      [{ quantity: 1, unitPriceKopecks: 25000, modifiersDeltaKopecks: 5000 }],
      'DINE_IN',
      null,
    );
    expect(result.subtotalKopecks).toBe(30000);
  });

  it('доставка: base + perKm × км, округление вверх до рубля', () => {
    // 1.5 км × 3000 коп/км = 4500 + base 20000 = 24500 → 245.00 (уже целое).
    const result = calculatePricing(
      [{ quantity: 1, unitPriceKopecks: 25000, modifiersDeltaKopecks: 0 }],
      'DELIVERY',
      { baseFeeKopecks: 20000, perKmKopecks: 3000, distanceMeters: 1500 },
    );
    expect(result.deliveryFeeKopecks).toBe(24500);
    expect(result.totalKopecks).toBe(25000 + 24500);
  });

  it('доставка округляется вверх до целого рубля', () => {
    // 1201 коп → 1300 коп (13.00 ₽).
    const result = calculatePricing(
      [{ quantity: 1, unitPriceKopecks: 0, modifiersDeltaKopecks: 0 }],
      'DELIVERY',
      { baseFeeKopecks: 1201, perKmKopecks: 0, distanceMeters: 0 },
    );
    expect(result.deliveryFeeKopecks).toBe(1300);
  });

  it('DELIVERY без delivery-данных → fee = 0', () => {
    const result = calculatePricing([{ quantity: 1, unitPriceKopecks: 10000, modifiersDeltaKopecks: 0 }], 'DELIVERY', null);
    expect(result.deliveryFeeKopecks).toBe(0);
  });

  it('DINE_IN/TAKEAWAY игнорируют delivery-данные', () => {
    const result = calculatePricing(
      [{ quantity: 1, unitPriceKopecks: 10000, modifiersDeltaKopecks: 0 }],
      'TAKEAWAY',
      { baseFeeKopecks: 5000, perKmKopecks: 1000, distanceMeters: 2000 },
    );
    expect(result.deliveryFeeKopecks).toBe(0);
  });

  it('пустая корзина → нули', () => {
    const result = calculatePricing([], 'DINE_IN', null);
    expect(result.subtotalKopecks).toBe(0);
    expect(result.totalKopecks).toBe(0);
  });

  it('T09: тариф — целочисленная формула ceilDiv(base×1000 + perKm×meters, 100000)×100', () => {
    // Точная стоимость 245.50 ₽ (base 20000 + 1.5 км × 3000 = 24500… округлим
    // на нецелом: base 20000 + 1500 м × 3333 = 24995 коп → 250.00 ₽).
    const result = calculatePricing(
      [{ quantity: 1, unitPriceKopecks: 0, modifiersDeltaKopecks: 0 }],
      'DELIVERY',
      { baseFeeKopecks: 20000, perKmKopecks: 3333, distanceMeters: 1500 },
    );
    expect(result.deliveryFeeKopecks).toBe(25000);
    expect(result.deliveryFeeKopecks % 100).toBe(0);
  });

  it('T09: property — 200k случайных тарифов: fee целые рубли, ≥ точной стоимости, < +1 ₽', () => {
    // Детерминированный LCG (без зависимости от Math.random).
    let seed = 123456789;
    const rnd = (max: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % max;
    };
    for (let i = 0; i < 200000; i++) {
      const base = rnd(50000); // 0…500 ₽
      const perKm = rnd(20000); // 0…200 ₽/км
      const meters = rnd(20000); // 0…20 км
      const result = calculatePricing(
        [{ quantity: 1, unitPriceKopecks: 0, modifiersDeltaKopecks: 0 }],
        'DELIVERY',
        { baseFeeKopecks: base, perKmKopecks: perKm, distanceMeters: meters },
      );
      const fee = result.deliveryFeeKopecks;
      const exactKopecks = base + (perKm * meters) / 1000; // точная стоимость (float — только как oracle)
      expect(Number.isInteger(fee)).toBe(true);
      expect(fee % 100).toBe(0); // всегда целые рубли
      expect(fee).toBeGreaterThanOrEqual(exactKopecks); // не недобираем
      expect(fee - exactKopecks).toBeLessThan(100); // округление вверх — не больше рубля
      expect(fee).toBe(Math.ceil(exactKopecks / 100) * 100); // совпадает с oracle
    }
  }, 30_000);
});