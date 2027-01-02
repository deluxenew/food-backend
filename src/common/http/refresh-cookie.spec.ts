/**
 * Юнит: S3 httpOnly refresh-cookie — парсинг Cookie-заголовка и флаги.
 * (configuration() не трогаем: флаги проверяются через buildRefreshCookieFlags.)
 */
import { describe, expect, it } from 'vitest';
import type { Request } from 'express';
import {
  REFRESH_COOKIE,
  buildRefreshCookieFlags,
  readRefreshCookie,
} from './refresh-cookie';

function reqWithCookie(header: string | undefined): Request {
  return { headers: { cookie: header } } as Request;
}

describe('refresh-cookie (S3)', () => {
  it('readRefreshCookie: находит токен среди других cookie', () => {
    expect(readRefreshCookie(reqWithCookie(`sp_session=x; ${REFRESH_COOKIE}=abc123; theme=dark`))).toBe('abc123');
  });

  it('readRefreshCookie: URL-декодирование значения', () => {
    expect(readRefreshCookie(reqWithCookie(`${REFRESH_COOKIE}=a%20b`))).toBe('a b');
  });

  it('readRefreshCookie: нет заголовка / нетcookie → null; похожее имя не считается', () => {
    expect(readRefreshCookie(reqWithCookie(undefined))).toBeNull();
    expect(readRefreshCookie(reqWithCookie('other=1'))).toBeNull();
    expect(readRefreshCookie(reqWithCookie(`${REFRESH_COOKIE}_old=1`))).toBeNull();
  });

  it('readRefreshCookie: битая percent-кодировка → null (не URIError/500)', () => {
    // T11: decodeURIComponent бросает URIError на невалидной percent-последовательности;
    // повреждённая cookie = отсутствие cookie, обработчик не падает.
    expect(readRefreshCookie(reqWithCookie(`${REFRESH_COOKIE}=%E0%A4%A`))).toBeNull();
    expect(readRefreshCookie(reqWithCookie(`${REFRESH_COOKIE}=%`))).toBeNull();
    // Битая cookie не мешает соседним валидным значениям.
    expect(readRefreshCookie(reqWithCookie(`sp_session=x; ${REFRESH_COOKIE}=%zz; theme=dark`))).toBeNull();
  });

  it('buildRefreshCookieFlags: httpOnly всегда; secure только в production', () => {
    const prod = buildRefreshCookieFlags({ NODE_ENV: 'production', REFRESH_TTL_DAYS: 7 });
    expect(prod).toMatchObject({ httpOnly: true, sameSite: 'lax', secure: true, path: '/', maxAge: 7 * 24 * 60 * 60 * 1000 });
    const dev = buildRefreshCookieFlags({ NODE_ENV: 'development', REFRESH_TTL_DAYS: 7 });
    expect(dev.secure).toBe(false);
    expect(dev.httpOnly).toBe(true);
  });
});