import { z } from 'zod';

/**
 * S12: нормализация email/идентификаторов на уровне DTO (zod transform).
 *
 * Email регистрозависим на уровне строки, но НЕ на уровне смысла: «John@x.com»
 * и «john@x.com» — один ящик. Без нормализации:
 *  - «John@x.com» зарегистрировался, «john@x.com» не смог войти (401);
 *  - занятость email обходилась регистром (409 только при точном совпадении);
 *  - ключи rate-limit'ов (login brute-force, OTP) дробились регистром.
 * Все email-поля и email-идентификаторы нормализуются: trim + toLowerCase.
 * Уникальность гарантируется на БД: partial unique index по lower(email)
 * (migrations/public/007) + case-insensitive поиск в UsersRepository.
 */

/** Email-поле: валидный email после trim + lowercase (макс. 200). */
export const emailField = z
  .string()
  .email()
  .max(200)
  .transform((v) => v.trim().toLowerCase());

/**
 * Идентификатор «email ИЛИ телефон» (password-request, otp-request/verify):
 * lowercase ТОЛЬКО если это email («@»). Телефоны не трогаем — нормализацию
 * телефона делает normalizePhone на стороне сервисов. minMessage — текст
 * 422-сообщения (сообщения маршрутов сохранены как были).
 */
export function identifierField(minMessage: string): z.ZodType<string> {
  return z
    .string()
    .min(1, minMessage)
    .max(200)
    .transform((v) => (v.includes('@') ? v.trim().toLowerCase() : v));
}