import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * sha256-хеш строки (hex). Используется для гостевых токенов заказов и
 * refresh-токенов: plaintext в БД не храним.
 */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * S15: сравнение двух hex-дайджестов за constant time — замена `===`
 * при сверке гостевых токенов (orders/order-access/payments): нет
 * timing-оракла по позиции первого расхождения. Несовпадение длин →
 * false (фиксированные sha256-hex-дайджесты; длина секрета не раскрывает).
 */
export function hexEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
