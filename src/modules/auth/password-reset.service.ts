import { Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, isNull, ne } from 'drizzle-orm';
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
 * S4: ЕДИНЫЙ нейтральный ответ запроса сброса — одинаков для неизвестного
 * аккаунта, аккаунта без email и успешной отправки (защита от перечисления
 * аккаунтов и утечки email; раньше были явные 404/422 и email в сообщении).
 */
const NEUTRAL_RESET_MESSAGE =
  'Если аккаунт с такими email или телефоном существует, ссылка для сброса пароля отправлена на почту аккаунта.';

/**
 * Восстановление пароля клиента через email.
 * Идентификатор запроса — email или телефон (связка почта-телефон в аккаунте):
 * по email или телефону находим пользователя и шлём ссылку сброса на его почту.
 * Токен одноразовый, хранится как sha256-хэш, живёт PASSWORD_RESET_TTL_MINUTES.
 *
 * S4: ответ запроса нейтрален и не раскрывает существование аккаунта;
 * consume токена сброса атомарный (claim-ом UPDATE ... RETURNING).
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
   * Запрос ссылки сброса. S4: неизвестный идентификатор или аккаунт без почты —
   * тихий no-op с ТОЖЕ САМЫМ нейтральным ответом (нет перечисления аккаунтов,
   * нет утечки email: сообщение не содержит адрес и не отличает исходы).
   */
  async requestReset(identifier: string): Promise<{ message: string }> {
    const raw = identifier.trim();
    const isEmail = raw.includes('@');
    const user = isEmail
      ? await this.users.findByEmail(raw)
      : await this.users.findByPhone(normalizePhone(raw));

    // Нет аккаунта или нет привязанной почты — ничего не шлём, ответ нейтрален.
    if (!user?.email) {
      return { message: NEUTRAL_RESET_MESSAGE };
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

    return { message: NEUTRAL_RESET_MESSAGE };
  }

  /**
   * Сброс пароля по токену из письма. Гасит сессии пользователя.
   * S4: consume атомарный — claim-ом `UPDATE ... WHERE usedAt IS NULL
   * AND expiresAt > now RETURNING`: конкурентные сбросы одного токена
   * выигрывают ровно один раз (раньше был race select-then-update).
   */
  async resetPassword(token: string, newPassword: string): Promise<{ message: string }> {
    const claimed = await db
      .update(passwordResetTokens)
      .set({ usedAt: new Date() })
      .where(
        and(
          eq(passwordResetTokens.tokenHash, hashToken(token)),
          isNull(passwordResetTokens.usedAt),
          gt(passwordResetTokens.expiresAt, new Date()),
        ),
      )
      .returning({ id: passwordResetTokens.id, userId: passwordResetTokens.userId });
    const row = claimed[0];
    if (!row) {
      throw new AppError(ErrorCode.TOKEN_INVALID, 'Ссылка сброса недействительна или истекла');
    }

    const user = await this.users.findById(row.userId);
    if (!user || !user.isActive) {
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Пользователь неактивен');
    }

    await this.users.setPassword(user.id, await this.password.hash(newPassword));
    // Остальные токены сброса этого пользователя больше не действуют.
    await db
      .delete(passwordResetTokens)
      .where(and(eq(passwordResetTokens.userId, user.id), ne(passwordResetTokens.id, row.id)));
    // Все активные сессии гасим — потребуется вход с новым паролем.
    await this.tokens.revokeAllForUser(user.id);

    return { message: 'Пароль обновлён. Войдите с новым паролем.' };
  }
}