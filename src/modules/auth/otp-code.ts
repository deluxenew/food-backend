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
  /** Email аккаунта, если пользователь найден. */
  userEmail: string | null;
  /** Явный email из запроса (новый гость). */
  explicitEmail?: string | null;
}

/**
 * Канал кода: telegram — если аккаунт привязан; иначе email (явный из запроса,
 * или аккаунта, или сам identifier-email). Нет канала — 422 (нечего отправить).
 */
export function resolveOtpChannel(input: OtpChannelInput): { channel: OtpChannel; target: string } {
  if (input.telegramChatId) {
    return { channel: 'telegram', target: input.telegramChatId };
  }
  const email = input.explicitEmail ?? input.userEmail ?? (input.identifierIsEmail ? input.identifier : null);
  if (!email) {
    throw new AppError(
      ErrorCode.VALIDATION_ERROR,
      'Не указан email для получения кода. Укажите email или привяжите Telegram.',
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
