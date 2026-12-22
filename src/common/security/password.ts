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

// S15: жёсткие пределы параметров scrypt, разобранных из stored-хеша.
// Подмененный/битый хеш (N=2^30 → гигабайты памяти и секунды CPU;
// Number('abc') → NaN → выброс Node) не должен приводить к DoS или 500.
// Мы всегда пишем scrypt$32768$8$1$... — любое отклонение = невалидные данные.
const SCRYPT_N_MAX = 1 << 20;
const SCRYPT_R_MAX = 16;
const SCRYPT_P_MAX = 4;

function parseScryptParams(n: string, r: string, p: string): { N: number; r: number; p: number } | null {
  const N = Number(n);
  const rVal = Number(r);
  const pVal = Number(p);
  if (!Number.isSafeInteger(N) || !Number.isSafeInteger(rVal) || !Number.isSafeInteger(pVal)) return null;
  if (N < 2 || rVal < 1 || pVal < 1) return null;
  if (N > SCRYPT_N_MAX || rVal > SCRYPT_R_MAX || pVal > SCRYPT_P_MAX) return null;
  if ((N & (N - 1)) !== 0) return null; // Node требует степень двойки (иначе выброс).
  // Память scrypt ≈ 128·N·r байт — не выше maxmem, иначе Node выбрасывает.
  if (128 * N * rVal > SCRYPT_MAXMEM) return null;
  return { N, r: rVal, p: pVal };
}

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
  // S15: параметры за пределами допустимых → невалидный хеш (fail-closed,
  // без выброса Node и без тяжёлой работы).
  const params = parseScryptParams(n, r, p);
  if (!params) return false;
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  if (expected.length === 0 || salt.length === 0) return false;
  const actual = (await scryptAsync(password.normalize('NFKC'), salt, expected.length, {
    ...params,
    maxmem: SCRYPT_MAXMEM,
  })) as Buffer;
  // timingSafeEqual: длины совпадают (проверили выше).
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}