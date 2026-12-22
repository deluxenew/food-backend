import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt) as (
  password: string | Buffer,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem?: number },
) => Promise<Buffer>;

// Фиксированные параметры: N=32768, r=8, p=1, соль 16 байт.
const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SALT_LENGTH = 16;
const KEY_LENGTH = 64;
// 128·N·r = 32 MiB — дефолтный лимит Node (32 MiB) не хватает, нужен запас.
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

/**
 * Чистые функции (без DI) — используются и из сервиса, и из скриптов/seed.
 * Формат хеша: scrypt$N$r$p$saltHex$hashHex. Только node:crypto,
 * никаких native-модулей с компиляцией (bcrypt/argon2 запрещены).
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const key = (await scryptAsync(password.normalize('NFKC'), salt, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  })) as Buffer;
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${key.toString('hex')}`;
}

/**
 * S5: dummy-хеш для уравнения времени ответа. При входе с неизвестным
 * email/phone scrypt выполняется по этому хешу, чтобы время ответа
 * совпадало со случаем существующего пользователя (нет оракула перебора
 * по времени). Пароль никогда не совпадёт (соль/ключ случайные), параметры
 * — те же, что у реальных хешей.
 */
export const DUMMY_PASSWORD_HASH =
  'scrypt$32768$8$1$e31488ca8c897a57203d1034b1e274e6$5c64e6156fd40475cd18e0369490341adc834eef640377acc52e282d215449906dfaafd6f86d545a61f180ee2fc76bbbd2bf191d596b6868f799e5b6a432b8f1';

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltHex, hashHex] = parts;
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  if (expected.length === 0 || salt.length === 0) return false;
  const actual = (await scryptAsync(password.normalize('NFKC'), salt, expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: SCRYPT_MAXMEM,
  })) as Buffer;
  // timingSafeEqual: длины совпадают (проверили выше).
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}