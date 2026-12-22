/**
 * OTP-вход клиента (R1.2b): запрос/проверка одноразового кода.
 * Канал: telegram (привязанный аккаунт) или email; код — 6 цифр, sha256+соль,
 * TTL 5 мин, попыток ≤5, одноразовый (атомарный consume). После кода —
 * AuthService.completeOtpCustomer. customer-entry без кода закрыт (410).
 */
import { Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { and, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import { db } from '../../database/connection';
import { otpCodes } from '../../database/schema/public/otp-codes';
import { configuration } from '../../config/configuration';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { MailService } from '../../common/mail/mail.service';
import { TelegramService } from '../notifications/telegram.service';
import { AuthService } from './auth.service';
import { UsersRepository } from './users.repository';
import {
  clearOtpVerifyFailures,
  isOtpVerifyLimited,
  registerOtpVerifyFailure,
} from './otp-verify-limit';
import type { TokenMeta } from './tokens.service';
import type { TokenPairResponse } from './dto/auth.dto';
import {
  OTP_MAX_ATTEMPTS,
  OTP_REQUESTS_PER_MINUTE,
  OTP_TTL_MS,
  generateOtpCode,
  hashOtpCode,
  normalizeOtpIdentifier,
  resolveOtpChannel,
  verifyOtpHash,
} from './otp-code';

const PURPOSE = 'customer_entry' as const;

export interface OtpRequestResult {
  channel: 'telegram' | 'email';
  expiresAt: string;
  /** Только mock/dev окружения (тесты ходим без сети) — в проде никогда. */
  code?: string;
}

@Injectable()
export class OtpService {
  private readonly logger = new Logger(OtpService.name);

  constructor(
    private readonly users: UsersRepository,
    private readonly auth: AuthService,
    private readonly mail: MailService,
    private readonly telegram: TelegramService,
  ) {}

  /** Код показывается в ответе только вне продакшена на mock-транспорте. */
  private exposeCode(): boolean {
    const cfg = configuration();
    if (cfg.NODE_ENV === 'production') return false;
    return (
      cfg.TELEGRAM_TRANSPORT === 'mock' ||
      cfg.NODE_ENV === 'test' ||
      (cfg.TELEGRAM_TRANSPORT === 'auto' && !cfg.TELEGRAM_BOT_TOKEN)
    );
  }

  async request(identifierRaw: string, explicitEmail?: string | null): Promise<OtpRequestResult> {
    const { key, isEmail } = normalizeOtpIdentifier(identifierRaw);
    const user = isEmail ? await this.users.findByEmail(key) : await this.users.findByPhone(key);
    const resolved = resolveOtpChannel({
      identifier: key,
      identifierIsEmail: isEmail,
      telegramChatId: user?.telegramChatId ?? null,
      // S1: существующий аккаунт → код только на его каналы; explicitEmail
      // учитывается лишь для нового гостя (accountFound=false).
      accountFound: user != null,
      userEmail: user?.email ?? null,
      explicitEmail,
    });

    // Лимит запросов на identifier за минуту (IP-throttle на роуте — дополнительно).
    const since = new Date(Date.now() - 60_000);
    const recent = await db
      .select({ id: otpCodes.id })
      .from(otpCodes)
      .where(and(eq(otpCodes.identifier, key), eq(otpCodes.purpose, PURPOSE), gte(otpCodes.createdAt, since)));
    if (recent.length >= OTP_REQUESTS_PER_MINUTE) {
      throw new AppError(ErrorCode.RATE_LIMITED, 'Слишком частые запросы кода — попробуйте позже');
    }

    const now = new Date();
    // Предыдущие активные коды инвалидируем: валиден только последний.
    await db
      .update(otpCodes)
      .set({ consumedAt: now })
      .where(and(eq(otpCodes.identifier, key), eq(otpCodes.purpose, PURPOSE), isNull(otpCodes.consumedAt)));

    const code = generateOtpCode();
    const salt = randomBytes(16).toString('hex');
    const expiresAt = new Date(now.getTime() + OTP_TTL_MS);
    await db.insert(otpCodes).values({
      identifier: key,
      codeHash: hashOtpCode(code, salt),
      codeSalt: salt,
      channel: resolved.channel,
      purpose: PURPOSE,
      expiresAt,
    });

    if (resolved.channel === 'telegram') {
      await this.telegram.sendDirectText(resolved.target, `Код входа: ${code}\nДействителен 5 минут. Никому не сообщайте этот код.`);
    } else {
      await this.mail.send({
        to: resolved.target,
        subject: 'Код входа',
        text: `Код подтверждения входа: ${code}\nДействителен 5 минут. Никому не сообщайте этот код.`,
      });
    }
    this.logger.debug(`OTP ${resolved.channel} запрошен для ${key.slice(0, 3)}…`);

    return {
      channel: resolved.channel,
      expiresAt: expiresAt.toISOString(),
      ...(this.exposeCode() ? { code } : {}),
    };
  }

  async verify(
    identifierRaw: string,
    code: string,
    tenantSlug: string | undefined,
    opts: { name?: string; email?: string | null },
    meta: TokenMeta,
  ): Promise<TokenPairResponse> {
    if (!tenantSlug) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Нужен tenant (slug точки)');
    }
    const { key, isEmail } = normalizeOtpIdentifier(identifierRaw);
    // S13: агрегированный лимит на identifier (15 неудач/час) — проверка ДО
    // чтения кода: новый код не сбрасывает защиту (иначе 3 запросов/мин ×
    // 5 попыток на код = до 900 проверок/час на один identifier).
    if (await isOtpVerifyLimited(key)) {
      throw new AppError(ErrorCode.RATE_LIMITED, 'Слишком много неудачных проверок кода — попробуйте позже');
    }
    const [row] = await db
      .select()
      .from(otpCodes)
      .where(and(eq(otpCodes.identifier, key), eq(otpCodes.purpose, PURPOSE)))
      .orderBy(desc(otpCodes.createdAt))
      .limit(1);
    if (!row || row.consumedAt || row.expiresAt.getTime() <= Date.now()) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Код не запрошен, истёк или уже использован');
    }
    if (row.attempts >= OTP_MAX_ATTEMPTS) {
      throw new AppError(ErrorCode.RATE_LIMITED, 'Исчерпаны попытки ввода кода. Запросите новый код.');
    }

    if (!verifyOtpHash(code, row.codeSalt, row.codeHash)) {
      // S13: неудача считается агрегированно на identifier (помимо per-code).
      await registerOtpVerifyFailure(key);
      const [updated] = await db
        .update(otpCodes)
        .set({ attempts: sql`${otpCodes.attempts} + 1` })
        .where(and(eq(otpCodes.id, row.id), isNull(otpCodes.consumedAt)))
        .returning({ attempts: otpCodes.attempts });
      if ((updated?.attempts ?? OTP_MAX_ATTEMPTS) >= OTP_MAX_ATTEMPTS) {
        throw new AppError(ErrorCode.RATE_LIMITED, 'Исчерпаны попытки ввода кода. Запросите новый код.');
      }
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Неверный код');
    }

    // Атомарный consume: параллельный verify с тем же кодом проиграет.
    const consumed = await db
      .update(otpCodes)
      .set({ consumedAt: new Date() })
      .where(and(eq(otpCodes.id, row.id), isNull(otpCodes.consumedAt)))
      .returning({ id: otpCodes.id });
    if (consumed.length === 0) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Код уже использован');
    }

    // S13: успешная проверка — агрегированный счётчик неудач сбрасывается.
    await clearOtpVerifyFailures(key);

    // Идентичность: телефон — нормализованный key. S1: email существующего
    // аккаунта берётся ТОЛЬКО из аккаунта (подсказка запроса игнорируется —
    // иначе атакующий привязал бы свой email к чужому аккаунту через код);
    // для нового гостя — подсказка запроса.
    const existing = isEmail ? await this.users.findByEmail(key) : await this.users.findByPhone(key);
    const phone = isEmail ? (existing?.phone ?? null) : key;
    const email = isEmail ? key : existing ? existing.email : (opts.email ?? null);
    return this.auth.completeOtpCustomer(
      tenantSlug,
      { phone, email, name: opts.name ?? existing?.name ?? 'Гость' },
      meta,
    );
  }
}
