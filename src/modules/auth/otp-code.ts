/**
 * Чистые хелперы OTP (R1.2b): генерация/хеш кода и выбор канала доставки.
 * Работа с БД — OtpService.
 */
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { AppError, ErrorCode } from '../../common/errors/app-error';

/** TTL кода входа — 5 минут. */
export const OTP_TTL_MS = 5 * 60_000;
/** Максимум неверных попыток ввода кода. */
export const OTP_MAX_ATTEMPTS = 5;
/** Лимит запросов кода на identifier за минуту (помимо IP-throttle). */
export const OTP_REQUESTS_PER_MINUTE = 3;

export type OtpChannel = 'telegram' | 'email';

/** 6-значный код (ведущие нули сохранены). */
export function generateOtpCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/** sha256(salt:code) hex — открытый код в БД не хранится. */
export function hashOtpCode(code: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${code}`, 'utf8').digest('hex');
}

/** Сверка хеша кода в constant-time (длины обязаны совпасть — обе hex-64). */
export function verifyOtpHash(code: string, salt: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashOtpCode(code, salt), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export interface OtpChannelInput {
  identifier: string;
  identifierIsEmail: boolean;
  /** chatId привязанного аккаунта (users.telegramChatId), если есть. */
  telegramChatId: string | null;
  /** S1: аккаунт по identifier найден (существующий пользователь). */
  accountFound: boolean;
  /** Email аккаунта, если пользователь найден и почта привязана. */
  userEmail: string | null;
  /** Явный email из запроса — учитывается ТОЛЬКО для нового гостя (S1). */
  explicitEmail?: string | null;
}

/**
 * Канал кода (S1 — защита от подмены email при OTP-захвате):
 *  - аккаунт найден → ТОЛЬКО его собственные каналы: привязанный Telegram,
 *    иначе email аккаунта. `explicitEmail` из запроса ИГНОРИРУЕТСЯ (иначе
 *    атакующий отправляет код себе и угоняет passwordless-аккаунт жертвы);
 *  - аккаунта нет (новый гость) → явный email из запроса либо сам
 *    identifier-email;
 * нет канала — 422 (нечего отправить). Сообщение нейтрально: факт
 * существования аккаунта по нему не раскрывается.
 */
export function resolveOtpChannel(input: OtpChannelInput): { channel: OtpChannel; target: string } {
  if (input.telegramChatId) {
    return { channel: 'telegram', target: input.telegramChatId };
  }
  const email = input.accountFound
    ? input.userEmail
    : (input.explicitEmail ?? (input.identifierIsEmail ? input.identifier : null));
  if (!email) {
    throw new AppError(
      ErrorCode.VALIDATION_ERROR,
      'Нет канала для отправки кода: привяжите email или Telegram к аккаунту либо укажите email нового гостя.',
    );
  }
  return { channel: 'email', target: email.trim().toLowerCase() };
}

/** Нормализация идентификатора: email → lowercase trim; телефон → без пробелов/скобок/дефисов. */
export function normalizeOtpIdentifier(identifier: string): { key: string; isEmail: boolean } {
  const raw = identifier.trim();
  if (raw.includes('@')) return { key: raw.toLowerCase(), isEmail: true };
  return { key: raw.replace(/[\s()-]/g, ''), isEmail: false };
}
