/** Чистые хелперы инвайта (R1.3a):TTL 7 дней, код — sha256(salt:code). */
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';

export const STAFF_INVITE_TTL_MS = 7 * 86_400_000;

export function generateInviteCode(): string {
  const bytes = new Uint8Array(24);
  for (let i = 0; i < bytes.length; i++) bytes[i] = randomInt(0, 256);
  return Buffer.from(bytes).toString('base64url');
}

export function hashInviteCode(code: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${code}`, 'utf8').digest('hex');
}

export function verifyInviteHash(code: string, salt: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashInviteCode(code, salt), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
