/**
 * R2.1a: правила лояльности «1 балл = 1 ₽» — чистые функции, без БД.
 * Деньги в копейках, баллы целые: 100 копеек = 1 балл.
 */
import { describe, expect, it } from 'vitest';
import {
  LOYALTY_DEFAULTS,
  maxRedeemPoints,
  parseLoyaltySettings,
  pointsForOrder,
  redeemDiscountKopecks,
} from './loyalty';

describe('parseLoyaltySettings', () => {
  it('пустой/мусорный jsonb → дефолты', () => {
    expect(parseLoyaltySettings(null)).toEqual({ ...LOYALTY_DEFAULTS });
    expect(parseLoyaltySettings(undefined)).toEqual({ ...LOYALTY_DEFAULTS });
    expect(parseLoyaltySettings('мусор')).toEqual({ ...LOYALTY_DEFAULTS });
    expect(parseLoyaltySettings([])).toEqual({ ...LOYALTY_DEFAULTS });
  });

  it('валидные настройки проходят как есть', () => {
    expect(parseLoyaltySettings({ enabled: true, earnPercent: 10, maxRedeemPercent: 30 })).toEqual({
      enabled: true,
      earnPercent: 10,
      maxRedeemPercent: 30,
    });
  });

  it('битые проценты (отрицательные, >100, строки, NaN) → fallback', () => {
    expect(parseLoyaltySettings({ earnPercent: -5 }).earnPercent).toBe(LOYALTY_DEFAULTS.earnPercent);
    expect(parseLoyaltySettings({ maxRedeemPercent: 101 }).maxRedeemPercent).toBe(LOYALTY_DEFAULTS.maxRedeemPercent);
    expect(parseLoyaltySettings({ earnPercent: '10' }).earnPercent).toBe(LOYALTY_DEFAULTS.earnPercent);
    expect(parseLoyaltySettings({ earnPercent: Number.NaN }).earnPercent).toBe(LOYALTY_DEFAULTS.earnPercent);
  });

  it('enabled: по умолчанию true, выключается только явным false', () => {
    expect(parseLoyaltySettings({}).enabled).toBe(true);
    expect(parseLoyaltySettings({ enabled: false }).enabled).toBe(false);
  });
});

describe('pointsForOrder', () => {
  it('неположительная сумма или нулевой процент → 0', () => {
    expect(pointsForOrder(0, 5)).toBe(0);
    expect(pointsForOrder(-100, 5)).toBe(0);
    expect(pointsForOrder(10000, 0)).toBe(0);
  });

  it('100 ₽ при 5% → 5 баллов; дробь отбрасывается (floor)', () => {
    expect(pointsForOrder(10000, 5)).toBe(5); // 100 ₽ × 5% = 5 ₽
    expect(pointsForOrder(1000, 5)).toBe(0); // 10 ₽ × 5% = 0,5 ₽ → 0
    expect(pointsForOrder(25000, 5)).toBe(12); // 250 ₽ × 5% = 12,5 ₽ → 12
  });

  it('100% — баллы равны сумме рублей заказа', () => {
    expect(pointsForOrder(10000, 100)).toBe(100);
  });
});

describe('maxRedeemPoints', () => {
  it('нулевая сумма/процент/баланс → 0', () => {
    expect(maxRedeemPoints(0, 50, 100)).toBe(0);
    expect(maxRedeemPoints(10000, 0, 100)).toBe(0);
    expect(maxRedeemPoints(10000, 50, 0)).toBe(0);
  });

  it('потолок = min(процент от суммы, баланс)', () => {
    expect(maxRedeemPoints(10000, 50, 100)).toBe(50); // 100 ₽ × 50% = 50 баллов ≤ баланс
    expect(maxRedeemPoints(10000, 50, 20)).toBe(20); // баланс ограничивает
  });
});

describe('redeemDiscountKopecks', () => {
  it('0 баллов → скидка 0; дробные/отрицательные → 422', () => {
    expect(redeemDiscountKopecks(0, 100, 10000, 50)).toBe(0);
    expect(() => redeemDiscountKopecks(-1, 100, 10000, 50)).toThrow(/целое/);
    expect(() => redeemDiscountKopecks(1.5, 100, 10000, 50)).toThrow(/целое/);
  });

  it('свыше баланса → 422 «Недостаточно баллов»', () => {
    expect(() => redeemDiscountKopecks(101, 100, 100000, 100)).toThrow(/Недостаточно баллов/);
  });

  it('свыше процента от суммы → 422 «Превышен лимит»', () => {
    // 100 ₽ × 50% = максимум 50 баллов
    expect(() => redeemDiscountKopecks(51, 100, 10000, 50)).toThrow(/Превышен лимит/);
  });

  it('успех: 10 баллов при 10 ₽ заказа = скидка 1000 копеек', () => {
    // 10 ₽ × 50% = 5 баллов потолок... берём заказ 100 ₽: лимит 50 баллов
    expect(redeemDiscountKopecks(10, 50, 10000, 50)).toBe(1000);
  });
});