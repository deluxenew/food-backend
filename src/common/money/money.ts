/**
 * Деньги: в БД — integer копейки (bigint), в API — строки рублей "250.00".
 * Никаких float: вся арифметика в целых копейках.
 */

const RUBLES_PATTERN = /^\d{1,12}\.\d{2}$/;

/** Копейки → строка рублей: 25000 → "250.00". */
export function kopecksToRubbles(kopecks: number): string {
  if (!Number.isInteger(kopecks)) {
    throw new Error(`Копейки должны быть целым числом, получено: ${kopecks}`);
  }
  const sign = kopecks < 0 ? '-' : '';
  const abs = Math.abs(kopecks);
  const rubles = Math.floor(abs / 100);
  const cents = String(abs % 100).padStart(2, '0');
  return `${sign}${rubles}.${cents}`;
}

/** Строка рублей → копейки: "250.00" → 25000. Строгий формат. */
export function parseRubbles(value: string): number {
  if (!RUBLES_PATTERN.test(value)) {
    throw new Error(`Невалидная сумма: "${value}" (ожидается формат "250.00")`);
  }
  const [rubles, cents] = value.split('.');
  return Number(rubles) * 100 + Number(cents);
}

/** Сумма массива копеек (арифметика без float). */
export function sumKopecks(values: readonly number[]): number {
  return values.reduce((acc, v) => {
    if (!Number.isInteger(v)) throw new Error(`Нечеловеческие копейки: ${v}`);
    return acc + v;
  }, 0);
}

/** Округление рублей вверх (тарифы доставки): 12.01 ₽ → 13.00 ₽ → 1300 копеек. */
export function roundUpToRubbles(kopecks: number): number {
  return Math.ceil(kopecks / 100) * 100;
}

/**
 * Т09: целочисленное деление с округлением вверх — БЕЗ float
 * (a % b и floor от целых точны до 2^53; Math.ceil(a/b) — нет).
 */
export function ceilDiv(a: number, b: number): number {
  if (!Number.isInteger(a) || !Number.isInteger(b) || b <= 0) {
    throw new Error(`ceilDiv: ожидаются целые, a=${a}, b=${b}`);
  }
  const rem = a % b;
  return Math.floor(a / b) + (rem > 0 ? 1 : 0);
}

/** Проверка: значение — валидная строка денег. */
export function isValidMoneyString(value: string): boolean {
  return RUBLES_PATTERN.test(value);
}