import { Injectable } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import { db } from '../../database/connection';
import { tenants } from '../../database/schema/public/tenants';

/** Публичные поля тенанта для ответа «мои точки». */
export interface TenantMembershipRow {
  id: string;
  slug: string;
  name: string;
}

/**
 * Доступ к public.tenants для эндпоинта GET /users/me/tenants.
 *
 * Текущая схема — одна точка на пользователя (users.tenant_id + CHECK),
 * поэтому отдельной таблицы membership нет; репозиторий намеренно не
 * завязан на tenant-схемы: список точек пользователя читается из public.
 */
@Injectable()
export class UsersTenantsRepository {
  /** Все точки платформы (для SUPER_ADMIN). */
  async listAllTenants(): Promise<TenantMembershipRow[]> {
    return db
      .select({ id: tenants.id, slug: tenants.slug, name: tenants.name })
      .from(tenants)
      .orderBy(asc(tenants.slug));
  }

  /** Одна точка по id (tenant_id пользователя). */
  async findTenantById(id: string): Promise<TenantMembershipRow | null> {
    const rows = await db
      .select({ id: tenants.id, slug: tenants.slug, name: tenants.name })
      .from(tenants)
      .where(eq(tenants.id, id))
      .limit(1);
    return rows[0] ?? null;
  }
}
