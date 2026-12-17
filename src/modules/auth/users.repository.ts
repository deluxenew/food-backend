import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { db } from '../../database/connection';
import { users, type userRoleEnum } from '../../database/schema/public/users';
import { tenants } from '../../database/schema/public/tenants';

export interface UserRow {
  id: string;
  email: string | null;
  phone: string | null;
  passwordHash: string | null;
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
    const rows = await db.select().from(users).where(eq(users.email, email)).limit(1);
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
   */
  async updateProfile(id: string, values: { name?: string; email?: string; phone?: string }): Promise<UserRow> {
    const rows = await db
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