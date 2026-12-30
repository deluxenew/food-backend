import { Injectable } from '@nestjs/common';
import { and, asc, eq, ilike, or, sql } from 'drizzle-orm';
import { db } from '../../database/connection';
import { tenants } from '../../database/schema/public/tenants';

export interface TenantRow {
  id: string;
  slug: string;
  schemaName: string;
  name: string;
  legalName: string | null;
  phone: string | null;
  email: string | null;
  plan: 'FREE' | 'BASIC' | 'BUSINESS' | 'PREMIUM';
  status: 'ACTIVE' | 'SUSPENDED' | 'CANCELLED';
  settings: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

/** Строка публичного каталога точек (без приватных/настроечных полей). */
export interface TenantDirectoryRow {
  id: string;
  slug: string;
  name: string;
  address: string | null;
}

/** Экранирование спецсимволов LIKE для шаблона (escape по умолчанию — `\`). */
function escapeLikePattern(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

type TenantSelect = typeof tenants.$inferSelect;

/** jsonb колонка → типизированный Record. */
export function mapTenant(row: TenantSelect): TenantRow {
  return { ...row, settings: (row.settings ?? {}) as Record<string, unknown> };
}

/** Репозиторий public.tenants. */
@Injectable()
export class TenantsRepository {
  async findById(id: string): Promise<TenantRow | null> {
    const rows = await db.select().from(tenants).where(eq(tenants.id, id)).limit(1);
    return rows[0] ? mapTenant(rows[0]) : null;
  }

  async findBySlug(slug: string): Promise<TenantRow | null> {
    const rows = await db.select().from(tenants).where(eq(tenants.slug, slug)).limit(1);
    return rows[0] ? mapTenant(rows[0]) : null;
  }

  async list(limit: number, offset: number): Promise<{ items: TenantRow[]; total: number }> {
    const rows = await db.select().from(tenants).limit(limit).offset(offset);
    const countRows = await db.select({ count: sql<number>`count(*)::int` }).from(tenants);
    return { items: rows.map(mapTenant), total: countRows[0]?.count ?? 0 };
  }

  /** Публичный каталог: только активные точки с адресом (для гостевого поиска). */
  async listActiveDirectoryRows(): Promise<TenantDirectoryRow[]> {
    return db
      .select({
        id: tenants.id,
        slug: tenants.slug,
        name: tenants.name,
        address: tenants.address,
      })
      .from(tenants)
      .where(eq(tenants.status, 'ACTIVE'))
      .orderBy(asc(tenants.name));
  }

  /**
   * Поиск активных точек по названию, слагу или адресу (case-insensitive).
   * Спецсимволы LIKE (`\ % _`) экранируются с дефолтным escape `\`.
   */
  async searchDirectoryRows(
    query: string,
    limit: number,
    offset = 0,
  ): Promise<TenantDirectoryRow[]> {
    const pattern = `%${escapeLikePattern(query.trim())}%`;
    return db
      .select({
        id: tenants.id,
        slug: tenants.slug,
        name: tenants.name,
        address: tenants.address,
      })
      .from(tenants)
      .where(
        and(
          eq(tenants.status, 'ACTIVE'),
          or(
            ilike(tenants.name, pattern),
            ilike(tenants.slug, pattern),
            ilike(tenants.address, pattern),
          ),
        ),
      )
      .orderBy(asc(tenants.name))
      .limit(limit)
      .offset(offset);
  }

  async create(values: {
    slug: string;
    schemaName: string;
    name: string;
    legalName?: string | null;
    phone?: string | null;
    email?: string | null;
    plan?: TenantRow['plan'];
  }): Promise<TenantRow> {
    const rows = await db.insert(tenants).values(values).returning();
    return mapTenant(rows[0]!);
  }

  async setStatus(id: string, status: TenantRow['status']): Promise<TenantRow | null> {
    const rows = await db
      .update(tenants)
      .set({ status, updatedAt: new Date() })
      .where(eq(tenants.id, id))
      .returning();
    return rows[0] ? mapTenant(rows[0]) : null;
  }

  async setPlan(id: string, plan: TenantRow['plan']): Promise<TenantRow | null> {
    const rows = await db
      .update(tenants)
      .set({ plan, updatedAt: new Date() })
      .where(eq(tenants.id, id))
      .returning();
    return rows[0] ? mapTenant(rows[0]) : null;
  }
}