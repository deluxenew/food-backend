import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, eq, isNull, ne } from 'drizzle-orm';
import { db } from '../../database/connection';
import { refreshTokens } from '../../database/schema/public/refresh-tokens';
import { users } from '../../database/schema/public/users';
import { configuration } from '../../config/configuration';
import { parseAccessTtlSeconds } from '../../config/env.schema';
import { AppError, ErrorCode } from '../../common/errors/app-error';

export interface AuthUser {
  id: string;
  role: string;
  tenantId: string | null;
  email: string | null;
  name: string;
  /**
   * Хеш пароля пользователя (A3): нужен только для claim emailVerified
   * в access-JWT (парольный аккаунт ≠ passwordless-гость). В payload не
   * попадает и наружу не отдаётся.
   */
  passwordHash: string | null;
}

export interface TokenMeta {
  userAgent?: string;
  ip?: string;
}

export interface IssuedPair {
  accessToken: string;
  refreshToken: string;
  /**
   * T14.8: срок жизни access-токена в СЕКУНДАХ (из env JWT_ACCESS_TTL).
   * Клиенты используют его для expiresAt; фолбэк — их текущая константа
   * (дефолт backend 15 мин = 900 с).
   */
  expiresIn: number;
}

/** T14.8: срок жизни access-токена в секундах (env JWT_ACCESS_TTL, дефолт '15m'). */
function accessTtlSeconds(): number {
  return parseAccessTtlSeconds(configuration().JWT_ACCESS_TTL);
}

/**
 * Access JWT (15 мин) + opaque refresh-токены (crypto.randomBytes).
 * Refresh хранится в БД как sha256-хеш; ротация при каждом refresh;
 * reuse-detection: предъявление отозванного токена → revoke всей family.
 */
@Injectable()
export class TokensService {
  constructor(private readonly jwt: JwtService) {}

  /** O2: familyId — сессия, из которой пришла мутация пароля (see revokeOtherFamilies). */
  signAccess(user: AuthUser, familyId?: string): string {
    return this.jwt.sign({
      sub: user.id,
      role: user.role,
      tenantId: user.tenantId,
      email: user.email,
      // A3: email-proof владения заказом (realtime) — только для аккаунтов
      // с паролем. Passwordless-гость (passwordHash NULL) claim'а не получает:
      // старый токен без claim тоже трактуются как emailVerified=false.
      emailVerified: user.passwordHash != null,
      ...(familyId ? { familyId } : {}),
    });
  }

  async issuePair(user: AuthUser, meta: TokenMeta, familyId: string = randomUUID()): Promise<IssuedPair> {
    const refreshToken = randomBytes(48).toString('base64url');
    const ttlDays = configuration().REFRESH_TTL_DAYS;
    await db.insert(refreshTokens).values({
      userId: user.id,
      tokenHash: this.hashToken(refreshToken),
      familyId,
      expiresAt: new Date(Date.now() + ttlDays * 86_400_000),
      userAgent: meta.userAgent ?? null,
      ip: meta.ip ?? null,
    });
    return { accessToken: this.signAccess(user, familyId), refreshToken, expiresIn: accessTtlSeconds() };
  }

  /**
   * Ротация с АТОМАРНЫМ claim'ом: UPDATE ... WHERE revokedAt IS NULL RETURNING.
   * При гонке двух одновременных refresh'ов с одним токеном claim побеждает
   * только один (row-lock + повторная проверка предиката под READ COMMITTED);
   * проигравший видит отозванный токен и distinctions ниже.
   *
   * Дискриминация отозванных предъявлений:
   *  - replacedBy заполнен → токен легитимно ротирован (проигравший гонки /
   *    устаревший токен) → 401 TOKEN_INVALID, family НЕ гасим (сессия жива);
   *  - replacedBy NULL → погашен logout'ом/reuse → настоящий reuse:
   *    гасим всю family + 401 TOKEN_REUSED.
   * Невалидный/просроченный/неактивный пользователь — тоже через outcome'ы
   * (транзакция не роллбечется на полпути: claim коммитится целиком).
   */
  async rotate(refreshToken: string, meta: TokenMeta): Promise<IssuedPair> {
    const hash = this.hashToken(refreshToken);
    const outcome = await db.transaction(async (tx) => {
      // Атомарный claim: гасим предъявленный токен, только если он ещё активен.
      const claimed = await tx
        .update(refreshTokens)
        .set({ revokedAt: new Date() })
        .where(and(eq(refreshTokens.tokenHash, hash), isNull(refreshTokens.revokedAt)))
        .returning();
      const row = claimed[0];

      if (!row) {
        // Токен не активен: либо не существует, либо уже отозван.
        const rows = await tx.select().from(refreshTokens).where(eq(refreshTokens.tokenHash, hash)).limit(1);
        const existing = rows[0];
        if (!existing) return { status: 'missing' as const };
        return existing.replacedBy
          ? { status: 'rotated' as const }
          : { status: 'reused' as const, familyId: existing.familyId };
      }

      if (row.expiresAt.getTime() < Date.now()) {
        return { status: 'expired' as const }; // claim уже погасил просроченный токен
      }

      const userRows = await tx.select().from(users).where(eq(users.id, row.userId)).limit(1);
      const user = userRows[0];
      if (!user || !user.isActive) {
        // Неактивный пользователь: гасим всю family (токен не переживает блокировку).
        await tx
          .update(refreshTokens)
          .set({ revokedAt: new Date() })
          .where(and(eq(refreshTokens.familyId, row.familyId), isNull(refreshTokens.revokedAt)));
        return { status: 'inactive' as const };
      }

      // Новый токен в той же family + связь replacedBy на старом.
      const newToken = randomBytes(48).toString('base64url');
      const ttlDays = configuration().REFRESH_TTL_DAYS;
      const [newRow] = await tx
        .insert(refreshTokens)
        .values({
          userId: user.id,
          tokenHash: this.hashToken(newToken),
          familyId: row.familyId,
          expiresAt: new Date(Date.now() + ttlDays * 86_400_000),
          userAgent: meta.userAgent ?? null,
          ip: meta.ip ?? null,
        })
        .returning({ id: refreshTokens.id });
      await tx.update(refreshTokens).set({ replacedBy: newRow?.id ?? null }).where(eq(refreshTokens.id, row.id));

      return { status: 'ok' as const, pair: { accessToken: this.signAccess(user, row.familyId), refreshToken: newToken, expiresIn: accessTtlSeconds() } };
    });

    switch (outcome.status) {
      case 'ok':
        return outcome.pair;
      case 'expired':
        throw new AppError(ErrorCode.TOKEN_INVALID, 'Refresh-токен просрочен');
      case 'missing':
        throw new AppError(ErrorCode.TOKEN_INVALID, 'Refresh-токен не найден');
      case 'rotated':
        // Проигравший гонки / устаревший токен: family жива, сессию не гасим.
        throw new AppError(ErrorCode.TOKEN_INVALID, 'Refresh-токен уже ротирован');
      case 'reused':
        // Настоящий reuse: гасим всю family (идемпотентно).
        await db
          .update(refreshTokens)
          .set({ revokedAt: new Date() })
          .where(and(eq(refreshTokens.familyId, outcome.familyId), isNull(refreshTokens.revokedAt)));
        throw new AppError(ErrorCode.TOKEN_REUSED, 'Повторное использование refresh-токена — сессия завершена');
      case 'inactive':
        throw new AppError(ErrorCode.UNAUTHORIZED, 'Пользователь неактивен');
    }
  }

  /** Logout: revoke всей family предъявленного токена (идемпотентно). */
  async revokeFamily(refreshToken: string): Promise<void> {
    const rows = await db.select().from(refreshTokens).where(eq(refreshTokens.tokenHash, this.hashToken(refreshToken))).limit(1);
    const row = rows[0];
    if (!row) return;
    await db
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(refreshTokens.familyId, row.familyId), isNull(refreshTokens.revokedAt)));
  }

  /** Смена пароля: гасим все активные refresh-токены пользователя (требование повторного входа). */
  async revokeAllForUser(userId: string): Promise<void> {
    await db
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));
  }

  /**
   * O2: смена/установка пароля — гасим ВСЕ активные refresh-семьи пользователя,
   * КРОМЕ текущей (по familyId из access-JWT). Текущая сессия продолжает
   * работать; остальные устройства/браузеры должны войти заново. Ротация внутри
   * текущей семьи сохраняет тот же familyId — смена пароля её не затрагивает.
   * Старые access-токены без claim'а → безопасный фолбэк (все сессии гасим).
   */
  async revokeOtherFamilies(userId: string, currentFamilyId?: string): Promise<void> {
    if (!currentFamilyId) {
      await this.revokeAllForUser(userId);
      return;
    }
    // F4: «текущая» семья должна быть ещё активна; иначе гасим всё
    // (например, logout уже отозвал её, а access-JWT ещё валиден).
    const currentRows = await db
      .select({ id: refreshTokens.id })
      .from(refreshTokens)
      .where(
        and(
          eq(refreshTokens.userId, userId),
          eq(refreshTokens.familyId, currentFamilyId),
          isNull(refreshTokens.revokedAt),
        ),
      )
      .limit(1);
    if (currentRows.length === 0) {
      await this.revokeAllForUser(userId);
      return;
    }
    await db
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(refreshTokens.userId, userId),
          ne(refreshTokens.familyId, currentFamilyId),
          isNull(refreshTokens.revokedAt),
        ),
      );
  }

  hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }
}