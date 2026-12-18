import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError, ErrorCode } from '../../common/errors/app-error';

/** Подписанный токен привязки Telegram (R1.2a): payload + HMAC-SHA256, TTL внутри. */
export interface TelegramLinkPayload {
  /** public.users.id владельца привязки. */
  uid: string;
  /** tenantId из JWT (null у SUPER_ADMIN). */
  tid: string | null;
  role: string;
  /** Срок действия, unix мс. */
  exp: number;
  /** Одноразовый идентификатор (строка telegram_link_tokens). */
  jti: string;
}

export const TELEGRAM_LINK_TTL_MS = 15 * 60_000;

function sign(payloadB64: string, secret: string): string {
  return createHmac('sha256', secret).update(payloadB64).digest('base64url');
}

/** Выпустить подписанный токен: base64url(payload).base64url(hmac). */
export function signLinkToken(
  input: { uid: string; tid: string | null; role: string; jti: string },
  secret: string,
  opts: { ttlMs?: number; now?: number } = {},
): { token: string; payload: TelegramLinkPayload } {
  const payload: TelegramLinkPayload = {
    uid: input.uid,
    tid: input.tid,
    role: input.role,
    exp: (opts.now ?? Date.now()) + (opts.ttlMs ?? TELEGRAM_LINK_TTL_MS),
    jti: input.jti,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return { token: `${payloadB64}.${sign(payloadB64, secret)}`, payload };
}

/** Проверить подпись (constant-time) и срок; вернуть payload или бросить 422. */
export function verifyLinkToken(token: string, secret: string, now: number = Date.now()): TelegramLinkPayload {
  const invalid = () => new AppError(ErrorCode.VALIDATION_ERROR, 'Ссылка привязки недействительна или истекла');
  const parts = token.split('.');
  if (parts.length !== 2) throw invalid();
  const [payloadB64, signature] = parts as [string, string];
  const expected = sign(payloadB64, secret);
  const givenBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(expected);
  if (givenBuf.length !== expectedBuf.length || !timingSafeEqual(givenBuf, expectedBuf)) throw invalid();
  let payload: TelegramLinkPayload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as TelegramLinkPayload;
  } catch {
    throw invalid();
  }
  if (!payload.uid || !payload.jti || typeof payload.exp !== 'number' || payload.exp <= now) throw invalid();
  return payload;
}
