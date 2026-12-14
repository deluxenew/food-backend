import { Injectable } from '@nestjs/common';
import { and, count, desc, eq, gte, ne, sum } from 'drizzle-orm';
import { db } from '../../database/connection';
import { withTenantTx } from '../../database/with-tenant-tx';
import { tenantSettings } from '../../database/schema/tenant/tenant-settings';
import { orders } from '../../database/schema/tenant/orders';
import { subscriptions } from '../../database/schema/public/subscriptions';
import { auditLogs } from '../../database/schema/public/audit-logs';
import { tenants, users } from '../../database/schema/public/index';
import { kopecksToRubbles } from '../../common/money/money';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { writeOutboxEvent } from '../outbox/outbox.service';
import { hashPassword } from '../../common/security/password';
import { randomBytes } from 'node:crypto';
import { TenantsRepository, mapTenant, type TenantRow } from './tenants.repository';
import { provisionSchema, finalizeProvisioning, schemaNameForSlug } from './tenant-defaults.service';
import type { RegisterDto } from '../auth/dto/auth.dto';

/** Тарифы подписок (копейки/месяц). */
export const PLAN_PRICES: Record<string, number> = {
  FREE: 0,
  BASIC: 99_000,
  BUSINESS: 249_000,
  PREMIUM: 499_000,
};

export interface SettingsResponse {
  logoUrl: string | null;
  colors: Record<string, string>;
  workingHours: Record<string, unknown>;
  deliveryZone: unknown;
  deliveryBaseFeeKopecks: number;
  deliveryPerKmKopecks: number;
  minOrderKopecks: number;
  currency: string;
  timezone: string;
  acceptsOrders: boolean;
}

/** Статистика заказов точки за последние 30 дней (исключая отменённые). */
export interface TenantStats30d {
  ordersCount30d: number;
  /** Сумма рублей в строковом виде ("750.00") — контракт денег. */
  revenue30d: string;
}

@Injectable()
export class TenantsService {
  constructor(private readonly repository: TenantsRepository) {}

  /**
   * Регистрация владельца: tenant + owner-user (одна tx public), затем
   * провижининг схемы, дефолты и outbox tenant.created.
   */
  async registerOwner(dto: RegisterDto): Promise<{ tenant: TenantRow; ownerUserId: string }> {
    const existing = await this.repository.findBySlug(dto.tenant.slug);
    if (existing) {
      throw new AppError(ErrorCode.CONFLICT, `Слаг "${dto.tenant.slug}" уже занят`);
    }
    const schemaName = schemaNameForSlug(dto.tenant.slug);

    const { tenant, ownerId } = await db.transaction(async (tx) => {
      const [tenant] = await tx.insert(tenants).values({
        slug: dto.tenant.slug,
        schemaName,
        name: dto.tenant.name,
        phone: dto.tenant.phone ?? null,
        email: dto.email,
        plan: 'FREE',
      }).returning();
      const [user] = await tx
        .insert(users)
        .values({
          email: dto.email,
          phone: dto.phone ?? null,
          passwordHash: await hashPassword(dto.password),
          name: dto.name,
          role: 'TENANT_OWNER',
          tenantId: tenant!.id,
        })
        .returning();
      return { tenant: mapTenant(tenant!), ownerId: user!.id };
    });

    await provisionSchema(schemaName);
    await finalizeProvisioning(tenant.id, tenant.name);
    return { tenant, ownerUserId: ownerId };
  }

  /** Провижининг тенанта платформой (SUPER_ADMIN). */
  async createTenant(input: {
    name: string;
    slug: string;
    plan?: TenantRow['plan'];
    ownerName?: string;
    ownerEmail?: string;
    ownerPassword?: string;
  }): Promise<{ tenant: TenantRow; ownerUserId: string | null; temporaryPassword: string | null }> {
    const existing = await this.repository.findBySlug(input.slug);
    if (existing) {
      throw new AppError(ErrorCode.CONFLICT, `Слаг "${input.slug}" уже занят`);
    }
    const schemaName = schemaNameForSlug(input.slug);
    const temporaryPassword = randomBytes(12).toString('base64url');

    let ownerId: string | null = null;
    const tenant = await db.transaction(async (tx) => {
      const [created] = await tx.insert(tenants).values({
        slug: input.slug,
        schemaName,
        name: input.name,
        plan: input.plan ?? 'FREE',
      }).returning();
      if (input.ownerEmail) {
        const [user] = await tx
          .insert(users)
          .values({
            email: input.ownerEmail,
            passwordHash: await hashPassword(input.ownerPassword ?? temporaryPassword),
            name: input.ownerName ?? 'Владелец',
            role: 'TENANT_OWNER',
            tenantId: created!.id,
          })
          .returning();
        ownerId = user!.id;
      }
      return mapTenant(created!);
    });

    await provisionSchema(schemaName);
    await finalizeProvisioning(tenant.id, tenant.name);
    await this.ensureSubscription(tenant.id, tenant.plan);
    return { tenant, ownerUserId: ownerId, temporaryPassword: input.ownerPassword ? null : temporaryPassword };
  }

  async list(limit: number, offset: number): Promise<{ items: (TenantRow & TenantStats30d)[]; total: number }> {
    const { items, total } = await this.repository.list(limit, offset);
    // Статистика 30d — по одному запросу на тенант через withTenantTx
    // (установленный паттерн кросс-тенантного доступа, см. platformSummary).
    const withStats: (TenantRow & TenantStats30d)[] = [];
    for (const t of items) {
      withStats.push({ ...t, ...(await this.ordersStats30d(t.id)) });
    }
    return { items: withStats, total };
  }

  /**
   * Живая агрегация заказов за последние 30 дней (без CANCELLED) по tenant-схеме.
   * Считается по orders, а не из ночных агрегатов order_stats_daily — данные
   * актуальны всегда, включая заказы текущего дня.
   */
  async ordersStats30d(tenantId: string): Promise<TenantStats30d> {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [agg] = await withTenantTx(tenantId, async (tx) =>
      tx
        .select({ orderCount: count(), revenueKopecks: sum(orders.totalKopecks) })
        .from(orders)
        .where(and(eq(orders.tenantId, tenantId), gte(orders.createdAt, since), ne(orders.status, 'CANCELLED'))),
    );
    return {
      ordersCount30d: agg?.orderCount ?? 0,
      revenue30d: kopecksToRubbles(Number(agg?.revenueKopecks ?? 0)),
    };
  }

  async getById(id: string): Promise<TenantRow> {
    const tenant = await this.repository.findById(id);
    if (!tenant) throw new AppError(ErrorCode.NOT_FOUND, 'Тенант не найден');
    return tenant;
  }

  async suspend(id: string): Promise<TenantRow> {
    const tenant = await this.getById(id);
    const updated = await this.repository.setStatus(id, 'SUSPENDED');
    await this.emitTenantEvent(tenant.id, 'tenant.suspended', { tenantId: tenant.id, status: 'SUSPENDED' });
    return updated!;
  }

  async activate(id: string): Promise<TenantRow> {
    const updated = await this.repository.setStatus(id, 'ACTIVE');
    if (!updated) throw new AppError(ErrorCode.NOT_FOUND, 'Тенант не найден');
    await this.emitTenantEvent(id, 'tenant.activated', { tenantId: id, status: 'ACTIVE' });
    return updated;
  }

  /** DELETE = status CANCELLED, схема НЕ дропается. */
  async cancel(id: string): Promise<TenantRow> {
    const updated = await this.repository.setStatus(id, 'CANCELLED');
    if (!updated) throw new AppError(ErrorCode.NOT_FOUND, 'Тенант не найден');
    await this.emitTenantEvent(id, 'tenant.suspended', { tenantId: id, status: 'CANCELLED' });
    return updated;
  }

  /** Смена плана: tenants.plan + subscriptions + outbox subscription.changed. */
  async changePlan(tenantId: string, plan: TenantRow['plan']): Promise<TenantRow> {
    await this.getById(tenantId);
    if (!PLAN_PRICES[plan]) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, `Неизвестный план: ${plan}`);
    }
    const updated = await this.repository.setPlan(tenantId, plan);
    await this.ensureSubscription(tenantId, plan);
    await writeOutboxEvent(db, {
      eventType: 'subscription.changed',
      aggregateType: 'subscription',
      aggregateId: tenantId,
      tenantId,
      payload: { v: 1, tenantId, plan, amountKopecks: PLAN_PRICES[plan] },
    });
    return updated!;
  }

  /**
   * Публичная инфа о точке для витрины (без авторизации): имя/статус/план
   * из public.tenants + публичный срез tenant_settings. PII (email) не отдаём.
   */
  async publicInfo(tenantId: string): Promise<{
    id: string;
    slug: string;
    name: string;
    status: string;
    plan: string;
    phone: string | null;
    settings: SettingsResponse;
  }> {
    const tenant = await this.getById(tenantId);
    const settings = await this.getSettings(tenantId);
    return {
      id: tenant.id,
      slug: tenant.slug,
      name: tenant.name,
      status: tenant.status,
      plan: tenant.plan,
      phone: tenant.phone,
      settings,
    };
  }

  async getSettings(tenantId: string): Promise<SettingsResponse> {
    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx.select().from(tenantSettings).where(eq(tenantSettings.tenantId, tenantId)).limit(1);
      const settings = rows[0];
      if (!settings) {
        throw new AppError(ErrorCode.NOT_FOUND, 'Настройки тенанта не найдены');
      }
      return toSettingsResponse(settings);
    });
  }

  async updateSettings(tenantId: string, patch: Partial<SettingsResponse>): Promise<SettingsResponse> {
    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .update(tenantSettings)
        .set({
          logoUrl: patch.logoUrl,
          colors: patch.colors,
          workingHours: patch.workingHours,
          deliveryZone: patch.deliveryZone as never,
          deliveryBaseFeeKopecks: patch.deliveryBaseFeeKopecks,
          deliveryPerKmKopecks: patch.deliveryPerKmKopecks,
          minOrderKopecks: patch.minOrderKopecks,
          acceptsOrders: patch.acceptsOrders,
          updatedAt: new Date(),
        })
        .where(eq(tenantSettings.tenantId, tenantId))
        .returning();
      const settings = rows[0];
      if (!settings) throw new AppError(ErrorCode.NOT_FOUND, 'Настройки тенанта не найдены');
      await writeOutboxEvent(tx, {
        eventType: 'tenant.settings_updated',
        aggregateType: 'tenant',
        aggregateId: tenantId,
        tenantId,
        payload: { v: 1, tenantId },
      });
      return toSettingsResponse(settings);
    });
  }

  /** Платформенный журнал аудита (SUPER_ADMIN). */
  async listAuditLogs(query: { tenantId?: string; limit: number }) {
    const rows = await db
      .select()
      .from(auditLogs)
      .where(query.tenantId ? eq(auditLogs.tenantId, query.tenantId) : undefined)
      .orderBy(desc(auditLogs.createdAt))
      .limit(query.limit);
    return rows.map((r) => ({
      id: r.id,
      tenantId: r.tenantId,
      userId: r.userId,
      action: r.action,
      entityType: r.entityType,
      entityId: r.entityId,
      changes: r.changes,
      requestId: r.requestId,
      ip: r.ip,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  /** Платформенные подписки с joined-данными точки (SUPER_ADMIN). */
  async listSubscriptions() {
    const rows = await db
      .select({ subscription: subscriptions, tenantSlug: tenants.slug, tenantName: tenants.name })
      .from(subscriptions)
      .innerJoin(tenants, eq(subscriptions.tenantId, tenants.id));
    return rows.map((r) => ({
      tenantId: r.subscription.tenantId,
      tenantSlug: r.tenantSlug,
      tenantName: r.tenantName,
      plan: r.subscription.plan,
      amount: kopecksToRubbles(r.subscription.amountKopecks),
      status: r.subscription.status,
      currentPeriodEnd: r.subscription.currentPeriodEnd.toISOString(),
      nextBillingAt: r.subscription.nextBillingAt.toISOString(),
    }));
  }

  async ensureSubscription(tenantId: string, plan: string): Promise<void> {
    const amount = PLAN_PRICES[plan] ?? 0;
    const now = new Date();
    const periodEnd = new Date(now.getTime() + 30 * 86_400_000);
    await db
      .insert(subscriptions)
      .values({
        tenantId,
        plan: plan as never,
        amountKopecks: amount,
        status: 'ACTIVE',
        currentPeriodEnd: periodEnd,
        nextBillingAt: periodEnd,
      })
      .onConflictDoUpdate({
        target: subscriptions.tenantId,
        set: { plan: plan as never, amountKopecks: amount, status: 'ACTIVE', updatedAt: new Date() },
      });
  }

  private async emitTenantEvent(tenantId: string, eventType: string, payload: Record<string, unknown>): Promise<void> {
    await writeOutboxEvent(db, {
      eventType,
      aggregateType: 'tenant',
      aggregateId: tenantId,
      tenantId,
      payload,
    });
  }
}

function toSettingsResponse(settings: typeof tenantSettings.$inferSelect): SettingsResponse {
  return {
    logoUrl: settings.logoUrl,
    colors: (settings.colors ?? {}) as Record<string, string>,
    workingHours: (settings.workingHours ?? {}) as Record<string, unknown>,
    deliveryZone: settings.deliveryZone,
    deliveryBaseFeeKopecks: settings.deliveryBaseFeeKopecks,
    deliveryPerKmKopecks: settings.deliveryPerKmKopecks,
    minOrderKopecks: settings.minOrderKopecks,
    currency: settings.currency,
    timezone: settings.timezone,
    acceptsOrders: settings.acceptsOrders,
  };
}