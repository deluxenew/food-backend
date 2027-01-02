import { Injectable, Logger } from '@nestjs/common';
import { and, count, desc, eq, sql } from 'drizzle-orm';
import { db } from '../../database/connection';
import { provisionSchema } from '../../database/tenant-schema.service';
import { subscriptions } from '../../database/schema/public/subscriptions';
import { invoices } from '../../database/schema/public/invoices';
import { auditLogs } from '../../database/schema/public/audit-logs';
import { tenants, users } from '../../database/schema/public/index';
import { kopecksToRubbles } from '../../common/money/money';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { writeOutboxEvent } from '../outbox/outbox.service';
import { recordAudit } from '../../common/interceptors/audit.interceptor';
import { requestContext } from '../../common/context/request-context';
import { hashPassword } from '../../common/security/password';
import { randomBytes } from 'node:crypto';
import { TenantsRepository, mapTenant, type TenantRow } from './tenants.repository';
import { PlatformSettingsService } from './platform-settings.service';
import { finalizeProvisioning, schemaNameForSlug } from './tenant-defaults.service';
import {
  ordersStats30d as computeOrdersStats30d,
  getTenantSettings,
  updateTenantSettings,
  type SettingsResponse,
  type TenantStats30d,
} from './tenant-data';
import type { RegisterDto } from '../auth/dto/auth.dto';
import type { InvoiceQueryDto, SubscriptionStatusDto } from './dto/tenants.dto';

/** Строка подписки в платформенном списке (B-SA2: аддитивно `id` — для PATCH/POST :id). */
export interface PlatformSubscriptionRow {
  id: string;
  tenantId: string;
  tenantSlug: string;
  tenantName: string;
  plan: string;
  amount: string;
  status: string;
  currentPeriodEnd: string;
  nextBillingAt: string;
}

/** Строка инвойса в платформенном списке (B-SA2): money — строка рублей. */
export interface PlatformInvoiceRow {
  id: string;
  tenantId: string;
  tenantSlug: string;
  tenantName: string;
  subscriptionId: string | null;
  amount: string;
  status: string;
  provider: string;
  providerInvoiceId: string | null;
  paidAt: string | null;
  createdAt: string;
}

@Injectable()
export class TenantsService {
  private readonly logger = new Logger(TenantsService.name);

  constructor(private readonly repository: TenantsRepository, private readonly settings: PlatformSettingsService) {}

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

    try {
      await provisionSchema(schemaName);
      await finalizeProvisioning(tenant.id, tenant.name);
    } catch (error) {
      // S6: компенсационное удаление сироты tenant+user+schema. Публичный роут
      // без него — вектор «загрязнения»: повторные попытки регистрации оставляют
      // строки в public.tenants (занятый слаг, мусор в таблице, ресурсы).
      // Best-effort: ошибка очистки не маскирует исходную ошибку провижининга.
      await this.rollbackRegistration(tenant.id, ownerId, schemaName);
      throw error;
    }
    return { tenant, ownerUserId: ownerId };
  }

  /** Best-effort очистка сироты после сбоя провижининга/дефолтов (S6). */
  private async rollbackRegistration(tenantId: string, ownerId: string, schemaName: string): Promise<void> {
    try {
      await db.delete(users).where(eq(users.id, ownerId));
      await db.delete(tenants).where(eq(tenants.id, tenantId));
      // schemaName валидирован (tenant_[a-z0-9_]{1,48}) — identifier экранирует drizzle.
      await db.execute(sql`DROP SCHEMA IF EXISTS ${sql.identifier(schemaName)} CASCADE`);
    } catch (error) {
      this.logger.error(
        { tenantId, ownerId, schemaName, err: error },
        'S6: компенсационная очистка сироты регистрации не завершена',
      );
    }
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
      withStats.push({ ...t, ...(await computeOrdersStats30d(t.id)) });
    }
    return { items: withStats, total };
  }

  async getById(id: string): Promise<TenantRow> {
    const tenant = await this.repository.findById(id);
    if (!tenant) throw new AppError(ErrorCode.NOT_FOUND, 'Тенант не найден');
    return tenant;
  }

  /**
   * K1: резолв тенанта для ПУБЛИЧНОЙ саморегистрации курьера по slug
   * (аналог проверки в AuthService.customerRegister). Не найден → 404
   * TENANT_NOT_FOUND; приостановлен/отменён → 403.
   */
  async getActiveBySlug(slug: string): Promise<TenantRow> {
    const tenant = await this.repository.findBySlug(slug);
    if (!tenant) {
      throw new AppError(ErrorCode.TENANT_NOT_FOUND, `Тенант "${slug}" не найден`);
    }
    if (tenant.status !== 'ACTIVE') {
      throw new AppError(ErrorCode.FORBIDDEN, 'Тенант приостановлен или недоступен');
    }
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

  /**
   * Смена плана: tenants.plan + subscriptions + outbox subscription.changed.
   * Цена тарифа — из настройки billing.plans (B-SA3); проверка «план есть в
   * map цен» (цена 0 у FREE — валидное значение, не truthiness).
   */
  async changePlan(tenantId: string, plan: TenantRow['plan']): Promise<TenantRow> {
    await this.getById(tenantId);
    const prices = await this.settings.getPlanPrices();
    if (!(plan in prices)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, `Неизвестный план: ${plan}`);
    }
    const updated = await this.repository.setPlan(tenantId, plan);
    await this.ensureSubscription(tenantId, plan);
    await writeOutboxEvent(db, {
      eventType: 'subscription.changed',
      aggregateType: 'subscription',
      aggregateId: tenantId,
      tenantId,
      payload: { v: 1, tenantId, plan, amountKopecks: prices[plan] },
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

  /** Настройки точки: тенант-схема — доступ в tenant-data.ts (арх-правило 5). */
  async getSettings(tenantId: string): Promise<SettingsResponse> {
    return getTenantSettings(tenantId);
  }

  async updateSettings(tenantId: string, patch: Partial<SettingsResponse>): Promise<SettingsResponse> {
    return updateTenantSettings(tenantId, patch);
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
  async listSubscriptions(): Promise<PlatformSubscriptionRow[]> {
    const rows = await db
      .select({ subscription: subscriptions, tenantSlug: tenants.slug, tenantName: tenants.name })
      .from(subscriptions)
      .innerJoin(tenants, eq(subscriptions.tenantId, tenants.id));
    return rows.map((r) => toSubscriptionRow(r.subscription, r.tenantSlug, r.tenantName));
  }

  /** Платформенные инвойсы (B-SA2): фильтры tenantId/status + пагинация. */
  async listInvoices(query: InvoiceQueryDto): Promise<{ items: PlatformInvoiceRow[]; total: number }> {
    const conditions = [];
    if (query.tenantId) conditions.push(eq(invoices.tenantId, query.tenantId));
    if (query.status) conditions.push(eq(invoices.status, query.status));
    const where = conditions.length > 0 ? and(...conditions) : undefined;

    const rows = await db
      .select({ invoice: invoices, tenantSlug: tenants.slug, tenantName: tenants.name })
      .from(invoices)
      .innerJoin(tenants, eq(invoices.tenantId, tenants.id))
      .where(where)
      .orderBy(desc(invoices.createdAt))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);
    const totals = await db.select({ total: count() }).from(invoices).where(where);

    return {
      items: rows.map((r) => ({
        id: r.invoice.id,
        tenantId: r.invoice.tenantId,
        tenantSlug: r.tenantSlug,
        tenantName: r.tenantName,
        subscriptionId: r.invoice.subscriptionId,
        amount: kopecksToRubbles(r.invoice.amountKopecks),
        status: r.invoice.status,
        provider: r.invoice.provider,
        providerInvoiceId: r.invoice.providerInvoiceId,
        paidAt: r.invoice.paidAt?.toISOString() ?? null,
        createdAt: r.invoice.createdAt.toISOString(),
      })),
      total: totals[0]?.total ?? 0,
    };
  }

  /**
   * Смена статуса подписки (B-SA2): только status + updatedAt — даты периода
   * не трогаются (сдвиг дат — исключительная прерогатива renew). CANCELLED у
   * подписки НЕ отменяет тенант (отмена точки — PATCH /platform/tenants/:id/status).
   */
  async changeSubscriptionStatus(id: string, status: SubscriptionStatusDto['status']): Promise<PlatformSubscriptionRow> {
    const existing = await this.findSubscription(id);
    await db.update(subscriptions).set({ status, updatedAt: new Date() }).where(eq(subscriptions.id, id));
    await this.audit('subscription.status_changed', existing.tenantId, id, { status: existing.status }, { status });
    await writeOutboxEvent(db, {
      eventType: 'subscription.status_changed',
      aggregateType: 'subscription',
      aggregateId: existing.tenantId,
      tenantId: existing.tenantId,
      payload: { v: 1, subscriptionId: id, tenantId: existing.tenantId, status },
    });
    return this.fetchSubscriptionRow(id);
  }

  /**
   * Продление подписки (B-SA2): период +30 дней от max(now, currentPeriodEnd),
   * статус ACTIVE, graceUntil=null; создаётся PENDING-инвойс периода
   * (сумма = amountKopecks подписки, provider mock).
   */
  async renewSubscription(id: string): Promise<PlatformSubscriptionRow> {
    const existing = await this.findSubscription(id);
    const base = existing.currentPeriodEnd.getTime() > Date.now() ? existing.currentPeriodEnd : new Date();
    const periodEnd = new Date(base.getTime() + 30 * 24 * 3_600_000);

    await db
      .update(subscriptions)
      .set({ status: 'ACTIVE', currentPeriodEnd: periodEnd, nextBillingAt: periodEnd, graceUntil: null, updatedAt: new Date() })
      .where(eq(subscriptions.id, id));
    await db.insert(invoices).values({
      tenantId: existing.tenantId,
      subscriptionId: id,
      amountKopecks: existing.amountKopecks,
      status: 'PENDING',
      provider: 'mock',
    });
    await this.audit(
      'subscription.renewed',
      existing.tenantId,
      id,
      { status: existing.status, currentPeriodEnd: existing.currentPeriodEnd.toISOString() },
      { status: 'ACTIVE', currentPeriodEnd: periodEnd.toISOString() },
    );
    await writeOutboxEvent(db, {
      eventType: 'subscription.renewed',
      aggregateType: 'subscription',
      aggregateId: existing.tenantId,
      tenantId: existing.tenantId,
      payload: {
        v: 1,
        subscriptionId: id,
        tenantId: existing.tenantId,
        currentPeriodEnd: periodEnd.toISOString(),
        amountKopecks: existing.amountKopecks,
      },
    });
    return this.fetchSubscriptionRow(id);
  }

  private async findSubscription(id: string): Promise<typeof subscriptions.$inferSelect> {
    const [row] = await db.select().from(subscriptions).where(eq(subscriptions.id, id)).limit(1);
    if (!row) throw new AppError(ErrorCode.NOT_FOUND, 'Подписка не найдена');
    return row;
  }

  private async fetchSubscriptionRow(id: string): Promise<PlatformSubscriptionRow> {
    const [row] = await db
      .select({ subscription: subscriptions, tenantSlug: tenants.slug, tenantName: tenants.name })
      .from(subscriptions)
      .innerJoin(tenants, eq(subscriptions.tenantId, tenants.id))
      .where(eq(subscriptions.id, id))
      .limit(1);
    if (!row) throw new AppError(ErrorCode.NOT_FOUND, 'Подписка не найдена');
    return toSubscriptionRow(row.subscription, row.tenantSlug, row.tenantName);
  }

  /** Семантический аудит с before/after (паритет PlatformUsersService.audit). */
  private async audit(action: string, tenantId: string, entityId: string, before: unknown, after: unknown): Promise<void> {
    try {
      await recordAudit({
        tenantId,
        userId: requestContext.user()?.id ?? null,
        action,
        entityType: 'subscription',
        entityId,
        before,
        after,
        requestId: requestContext.requestId() ?? null,
      });
    } catch {
      // Аудит не роняет ответ (образец AuditInterceptor).
    }
  }

  async ensureSubscription(tenantId: string, plan: string): Promise<void> {
    // Цена тарифа — из настройки billing.plans с fallback на встроенную константу (B-SA3).
    const amount = (await this.settings.getPlanPrices())[plan] ?? 0;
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

function toSubscriptionRow(
  subscription: typeof subscriptions.$inferSelect,
  tenantSlug: string,
  tenantName: string,
): PlatformSubscriptionRow {
  return {
    id: subscription.id,
    tenantId: subscription.tenantId,
    tenantSlug,
    tenantName,
    plan: subscription.plan,
    amount: kopecksToRubbles(subscription.amountKopecks),
    status: subscription.status,
    currentPeriodEnd: subscription.currentPeriodEnd.toISOString(),
    nextBillingAt: subscription.nextBillingAt.toISOString(),
  };
}