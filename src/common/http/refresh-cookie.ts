/**
 * S3: refresh-токен живёт ТОЛЬКО в httpOnly-cookie `refresh_token`.
 *
 * Why: раньше пара токенов возвращалась в JSON-теле, фронтенд хранил
 * refreshToken в JS-доступной cookie — XSS вычитывал долгоживущий токен
 * и угонял refresh-семью. Теперь:
 *  - токен не возвращается в теле ответов (issue/rotate) и не читается JS;
 *  - cookie httpOnly → document.cookie его не видит;
 *  - sameSite=lax → браузер НЕ прикладывает cookie к cross-site POST
 *    (CSRF на /auth/refresh и /auth/logout закрыт);
 *  - secure в production (только https).
 *
 * Тело `{refreshToken}` на входе refresh/logout осталось легаси-фолбэком
 * для не-браузерных API-клиентов (скрипты, e2e-гонки); браузерный фронтенд
 * его больше не отправляет.
 */
import type { Request, Response } from 'express';
import { configuration } from '../../config/configuration';

export const REFRESH_COOKIE = 'refresh_token';

export interface RefreshCookieFlags {
  httpOnly: boolean;
  sameSite: 'lax';
  secure: boolean;
  path: '/';
  maxAge: number;
}

/** Флаги cookie: secure только в production; maxAge = REFRESH_TTL_DAYS. */
export function buildRefreshCookieFlags(env: { NODE_ENV: string; REFRESH_TTL_DAYS: number }): RefreshCookieFlags {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.NODE_ENV === 'production',
    path: '/',
    maxAge: env.REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000,
  };
}

/** Ставит refresh-токен в httpOnly-cookie (после issue/rotate). */
export function setRefreshCookie(res: Response, token: string): void {
  res.cookie(REFRESH_COOKIE, token, buildRefreshCookieFlags(configuration()));
}

/** Гасит cookie (logout / отсутствие токена). */
export function clearRefreshCookie(res: Response): void {
  res.clearCookie(REFRESH_COOKIE, { path: '/' });
}

/**
 * Читает refresh_token из заголовка Cookie (без зависимости cookie-parser:
 * один конкретный cookie — ручной парсинг header'а).
 *
 * T11: битая percent-кодировка в значении (`decodeURIComponent` бросает
 * URIError) трактуется как ОТСУТСТВИЕ cookie (null), а не 500: сценарий
 * refresh/logout с повреждённой cookie даёт 401 «Нужен refresh-токен»,
 * а не падение обработчика.
 */
export function readRefreshCookie(req: Request): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === REFRESH_COOKIE) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        // URIError: невалидная percent-последовательность — cookie считаем отсутствующей.
        return null;
      }
    }
  }
  return null;
}