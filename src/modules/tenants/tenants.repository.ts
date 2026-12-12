import { Injectable } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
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