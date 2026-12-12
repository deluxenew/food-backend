import { describe, expect, it } from 'vitest';
import { isValidMoneyString, kopecksToRubbles, parseRubbles, roundUpToRubbles, sumKopecks } from './money';

describe('money', () => {
  describe('kopecksToRubbles', () => {
    it('конвертирует копейки в строку рублей', () => {
      expect(kopecksToRubbles(25000)).toBe('250.00');
      expect(kopecksToRubbles(0)).toBe('0.00');
      expect(kopecksToRubbles(99)).toBe('0.99');
      expect(kopecksToRubbles(100)).toBe('1.00');
      expect(kopecksToRubbles(1005)).toBe('10.05');
    });

    it('поддерживает отрицательные суммы', () => {
      expect(kopecksToRubbles(-25000)).toBe('-250.00');
    });

    it('отбрасывает нецелые копейки', () => {
      expect(() => kopecksToRubbles(250.5)).toThrow();
    });
  });

  describe('parseRubbles', () => {
    it('парсит строго форматированные строки', () => {
      expect(parseRubbles('250.00')).toBe(25000);
      expect(parseRubbles('0.99')).toBe(99);
      expect(parseRubbles('1000000.00')).toBe(100000000);
    });

    it('отклоняет невалидные форматы', () => {
      expect(() => parseRubbles('250')).toThrow();
      expect(() => parseRubbles('250.0')).toThrow();
      expect(() => parseRubbles('250.000')).toThrow();
      expect(() => parseRubbles('-250.00')).toThrow();
      expect(() => parseRubbles('abc')).toThrow();
    });

    it('roundtrip: parse(kopecksToRubbles(x)) === x', () => {
      for (const kopecks of [0, 1, 99, 100, 25000, 123456]) {
        expect(parseRubbles(kopecksToRubbles(kopecks))).toBe(kopecks);
      }
    });
  });

  describe('sumKopecks', () => {
    it('суммирует без float-погрешностей', () => {
      expect(sumKopecks([0.1 * 0, 10, 20, 30])).toBe(60);
      expect(sumKopecks([])).toBe(0);
      expect(() => sumKopecks([10, 20.5])).toThrow();
    });
  });

  describe('roundUpToRubbles', () => {
    it('округляет вверх до целого рубля', () => {
      expect(roundUpToRubbles(1201)).toBe(1300);
      expect(roundUpToRubbles(1200)).toBe(1200);
      expect(roundUpToRubbles(1)).toBe(100);
    });
  });

  describe('isValidMoneyString', () => {
    it('проверяет валидность строки денег', () => {
      expect(isValidMoneyString('250.00')).toBe(true);
      expect(isValidMoneyString('0.00')).toBe(true);
      expect(isValidMoneyString('250')).toBe(false);
      expect(isValidMoneyString('2.5')).toBe(false);
    });
  });
});