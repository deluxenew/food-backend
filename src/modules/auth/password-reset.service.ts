import { Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { and, eq, ne } from 'drizzle-orm';
import { db } from '../../database/connection';
import { passwordResetTokens } from '../../database/schema/public/password-reset-tokens';
import { configuration } from '../../config/configuration';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { MailService } from '../../common/mail/mail.service';
import { PasswordService } from './password.service';
import { TokensService } from './tokens.service';
import { UsersRepository } from './users.repository';

function normalizePhone(phone: string): string {
  return phone.replace(/[\s()-]/g, '');
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Восстановление пароля клиента через email.
 * Идентификатор запроса — email или телефон (связка почта-телефон в аккаунте):
 * по email или телефону находим пользователя и шлём ссылку сброса на его почту.
 * Токен одноразовый, хранится как sha256-хеш, живёт PASSWORD_RESET_TTL_MINUTES.
 */
@Injectable()
export class PasswordResetService {
  constructor(
    private readonly users: UsersRepository,
    private readonly password: PasswordService,
    private readonly mail: MailService,
    private readonly tokens: TokensService,
  ) {}

  /**
   * Запрос ссылки сброса. При отсутствии аккаунта или привязанной почты
   * отвечаем понятной ошибкой (демо-проект: приоритет — обратная связь;
   * про перебор аккаунтов см. комментарий внутри).
   */
  async requestReset(identifier: string): Promise<{ message: string }> {
    const raw = identifier.trim();
    const isEmail = raw.includes('@');
    const user = isEmail
      ? await this.users.findByEmail(raw)
      : await this.users.findByPhone(normalizePhone(raw));

    // ВНИМАНИЕ: явные ошибки раскрывают факт существования аккаунта. Для
    // продакшена здесь стоит возвращать нейтральный 200 и не слать ничего.
    if (!user) {
      throw new AppError(ErrorCode.NOT_FOUND, 'Аккаунт не найден. Проверьте email или телефон.');
    }
    if (!user.email) {
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        'К аккаунту не привязана электронная почта — восстановите доступ через поддержку.',
      );
    }

    const token = randomBytes(48).toString('base64url');
    const ttlMinutes = configuration().PASSWORD_RESET_TTL_MINUTES;

    // Валиден только последний запрос: гасим прежние токены пользователя.
    await db.delete(passwordResetTokens).where(eq(passwordResetTokens.userId, user.id));
    await db.insert(passwordResetTokens).values({
      userId: user.id,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + ttlMinutes * 60_000),
    });

    const link = `${configuration().FRONTEND_BASE_URL}/client/reset-password?token=${token}`;
    await this.mail.send({
      to: user.email,
      subject: 'Восстановление пароля',
      text:
        `Здравствуйте, ${user.name}!\n\n` +
        `Для восстановления пароля откройте ссылку:\n${link}\n\n` +
        `Ссылка действует ${ttlMinutes} минут и может быть использована один раз.\n` +
        `Если вы не запрашивали сброс, просто проигнорируйте это письмо.`,
    });

    return { message: `Ссылка для сброса пароля отправлена на ${user.email}.` };
  }

  /** Сброс пароля по токену из письма. Гасит сессии пользователя. */
  async resetPassword(token: string, newPassword: string): Promise<{ message: string }> {
    const rows = await db
      .select()
      .from(passwordResetTokens)
      .where(eq(passwordResetTokens.tokenHash, hashToken(token)))
      .limit(1);
    const row = rows[0];
    if (!row || row.usedAt || row.expiresAt.getTime() < Date.now()) {
      throw new AppError(ErrorCode.TOKEN_INVALID, 'Ссылка сброса недействительна или истекла');
    }

    const user = await this.users.findById(row.userId);
    if (!user || !user.isActive) {
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Пользователь неактивен');
    }

    await this.users.setPassword(user.id, await this.password.hash(newPassword));
    await db.update(passwordResetTokens).set({ usedAt: new Date() }).where(eq(passwordResetTokens.id, row.id));
    // Остальные токены сброса этого пользователя больше не действуют.
    await db
      .delete(passwordResetTokens)
      .where(and(eq(passwordResetTokens.userId, user.id), ne(passwordResetTokens.id, row.id)));
    // Все активные сессии гасим — потребуется вход с новым паролем.
    await this.tokens.revokeAllForUser(user.id);

    return { message: 'Пароль обновлён. Войдите с новым паролем.' };
  }
}