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