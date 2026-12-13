import { createHash } from 'node:crypto';

/**
 * sha256-хеш строки (hex). Используется для гостевых токенов заказов и
 * refresh-токенов: plaintext в БД не храним.
 */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}