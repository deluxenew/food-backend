import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../../database/connection';
import { refreshTokens } from '../../database/schema/public/refresh-tokens';
import { users } from '../../database/schema/public/users';
import { configuration } from '../../config/configuration';
import { AppError, ErrorCode } from '../../common/errors/app-error';

export interface AuthUser {
  id: string;
  role: string;
  tenantId: string | null;
  email: string | null;
  name: string;
}

export interface TokenMeta {
  userAgent?: string;
  ip?: string;
}

export interface IssuedPair {
  accessToken: string;
  refreshToken: string;
}

/**
 * Access JWT (15 мин) + opaque refresh-токены (crypto.randomBytes).
 * Refresh хранится в БД как sha256-хеш; ротация при каждом refresh;
 * reuse-detection: предъявление отозванного токена → revoke всей family.
 */
@Injectable()
export class TokensService {
  constructor(private readonly jwt: JwtService) {}

  signAccess(user: AuthUser): string {
    return this.jwt.sign({
      sub: user.id,
      role: user.role,
      tenantId: user.tenantId,
      email: user.email,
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
    return { accessToken: this.signAccess(user), refreshToken };
  }

  /**
   * Ротация: предъявленный токен гасится (replacedBy → новый), выдаётся новый
   * в той же family. Reuse отозванного → revoke всей family + 401 TOKEN_REUSED.
   */
  async rotate(refreshToken: string, meta: TokenMeta): Promise<IssuedPair> {
    const hash = this.hashToken(refreshToken);
    const rows = await db.select().from(refreshTokens).where(eq(refreshTokens.tokenHash, hash)).limit(1);
    const row = rows[0];
    if (!row) {
      throw new AppError(ErrorCode.TOKEN_INVALID, 'Refresh-токен не найден');
    }

    if (row.revokedAt) {
      // Reuse-detection: токен уже был использован — вероятно компромат, гасим family.
      await db
        .update(refreshTokens)
        .set({ revokedAt: new Date() })
        .where(and(eq(refreshTokens.familyId, row.familyId), isNull(refreshTokens.revokedAt)));
      throw new AppError(ErrorCode.TOKEN_REUSED, 'Повторное использование refresh-токена — сессия завершена');
    }

    if (row.expiresAt.getTime() < Date.now()) {
      await db.update(refreshTokens).set({ revokedAt: new Date() }).where(eq(refreshTokens.id, row.id));
      throw new AppError(ErrorCode.TOKEN_INVALID, 'Refresh-токен просрочен');
    }

    const user = await this.loadAuthUser(row.userId);
    const pair = await this.issuePair(user, meta, row.familyId);

    const newRows = await db
      .select({ id: refreshTokens.id })
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, this.hashToken(pair.refreshToken)))
      .limit(1);
    await db
      .update(refreshTokens)
      .set({ revokedAt: new Date(), replacedBy: newRows[0]?.id ?? null })
      .where(eq(refreshTokens.id, row.id));

    return pair;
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

  private async loadAuthUser(userId: string): Promise<AuthUser> {
    const rows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    const user = rows[0];
    if (!user || !user.isActive) {
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Пользователь неактивен');
    }
    return { id: user.id, role: user.role, tenantId: user.tenantId, email: user.email, name: user.name };
  }

  hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }
}