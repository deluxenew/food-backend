import { Injectable } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { db, type Database } from '../../database/connection';
import { users, type userRoleEnum } from '../../database/schema/public/users';
import { passwordResetTokens } from '../../database/schema/public/password-reset-tokens';
import { tenants } from '../../database/schema/public/tenants';

export interface UserRow {
  id: string;
  email: string | null;
  phone: string | null;
  passwordHash: string | null;
  /** URL аватара (O1): /uploads/avatars/<userId>.<ext>; null — не загружен. */
  avatarUrl: string | null;
  /** Telegram (R1.2a): привязанный chatId; null — не привязан. */
  telegramChatId: string | null;
  name: string;
  role: (typeof userRoleEnum.enumValues)[number];
  tenantId: string | null;
  isActive: boolean;
}

/** Репозиторий public.users — только публичный уровень. */
@Injectable()
export class UsersRepository {
  async findById(id: string): Promise<UserRow | null> {
    const rows = await db.select().from(users).where(eq(users.id, id)).limit(1);
    return rows[0] ?? null;
  }

  async findByEmail(email: string): Promise<UserRow | null> {
    // S12: регистронезависимый поиск — легаси-email могли записаться в любом
    // регистре (нормализация trim+lowercase на DTO введена только с S12).
    // Уникальность при этом гарантирует partial unique index по lower(email)
    // (migrations/public/007_email_lower_unique.sql).
    const rows = await db
      .select()
      .from(users)
      .where(sql`lower(${users.email}) = ${email.toLowerCase()}`)
      .limit(1);
    return rows[0] ?? null;
  }

  async findByPhone(phone: string): Promise<UserRow | null> {
    const rows = await db.select().from(users).where(eq(users.phone, phone)).limit(1);
    return rows[0] ?? null;
  }

  async create(values: {
    email?: string | null;
    phone?: string | null;
    passwordHash?: string | null;
    name: string;
    role: UserRow['role'];
    tenantId: string | null;
  }): Promise<UserRow> {
    const rows = await db.insert(users).values(values).returning();
    return rows[0]!;
  }

  async touchLogin(id: string): Promise<void> {
    await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, id));
  }

  /**
   * Обновление профиля (B1): белый список полей задаётся вызывающей стороной
   * (AuthService собирает payload из name/email/phone), updatedAt всегда свежий.
   * B2: executor — транзакция вызывающей стороны (TenantTx с search_path
   * тенанта + public): обновление public.users и карточки customers в одной
   * транзакции (атомарность). Имя таблицы неквалифицировано — в search_path
   * тенантовой транзакции таблицы users в схеме тенанта нет, резолвится в
   * public.users (см. publicSchema shim в schema/public/tenants.ts).
   */
  async updateProfile(
    id: string,
    values: { name?: string; email?: string; phone?: string },
    executor: Database = db,
  ): Promise<UserRow> {
    const rows = await executor
      .update(users)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(users.id, id))
      .returning();
    return rows[0]!;
  }

  /** Установка/смена хеша пароля (регистрация с паролем, сброс пароля). */
  async setPassword(id: string, passwordHash: string): Promise<void> {
    await db
      .update(users)
      .set({ passwordHash, updatedAt: new Date() })
      .where(eq(users.id, id));
  }

  /**
   * F2: ручная смена/установка пароля (O2) гасит все выпущенные токены
   * сброса пользователя — прежняя ссылка из письма больше не работает.
   */
  async clearPasswordResetTokens(id: string): Promise<void> {
    await db.delete(passwordResetTokens).where(eq(passwordResetTokens.userId, id));
  }

  /** Установка URL аватара (O1): возвращает обновлённую строку (для аудита). */
  async setAvatar(id: string, avatarUrl: string): Promise<UserRow> {
    const rows = await db
      .update(users)
      .set({ avatarUrl, updatedAt: new Date() })
      .where(eq(users.id, id))
      .returning();
    return rows[0]!;
  }

  /** План тенанта пользователя (для /auth/me). */
  async getTenantPlan(tenantId: string): Promise<string | null> {
    const rows = await db.select({ plan: tenants.plan }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
    return rows[0]?.plan ?? null;
  }

  /** Слаг тенанта пользователя (для auth-ответов). */
  async getTenantSlug(tenantId: string): Promise<string | null> {
    const rows = await db.select({ slug: tenants.slug }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
    return rows[0]?.slug ?? null;
  }
}