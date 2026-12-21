import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { paginationQuerySchema, pageMeta } from '../../common/dto/pagination.dto';
import { requireTenantId } from '../../common/tenant-required';
import { TenantsService } from './tenants.service';
import {
  auditQuerySchema,
  createTenantSchema,
  invoiceQuerySchema,
  settingsPatchSchema,
  subscriptionStatusPatchSchema,
  tenantPlanSchema,
  tenantStatusSchema,
  uuidParamSchema,
  type AuditQueryDto,
  type CreateTenantDto,
  type InvoiceQueryDto,
  type SettingsPatchDto,
  type SubscriptionStatusDto,
  type TenantPlanDto,
  type TenantStatusDto,
} from './dto/tenants.dto';

/** Платформенные операции (SUPER_ADMIN). */
@Controller('platform/tenants')
@Roles('SUPER_ADMIN')
export class PlatformTenantsController {
  constructor(private readonly tenants: TenantsService) {}

  @Get()
  async list(@Query(zodPipe({ query: paginationQuerySchema })) query: { page: number; pageSize: number }) {
    const { items, total } = await this.tenants.list(query.pageSize, (query.page - 1) * query.pageSize);
    return {
      data: items.map((t) => ({
        id: t.id,
        slug: t.slug,
        name: t.name,
        plan: t.plan,
        status: t.status,
        // Живая статистика 30d (без отменённых заказов) — см. api-contract.md.
        ordersCount30d: t.ordersCount30d,
        revenue30d: t.revenue30d,
        createdAt: t.createdAt.toISOString(),
      })),
      meta: pageMeta(query.page, query.pageSize, total),
    };
  }

  @Get(':id')
  async get(@Param('id', zodPipe({ param: uuidParamSchema })) id: string) {
    const t = await this.tenants.getById(id);
    return {
      id: t.id,
      slug: t.slug,
      name: t.name,
      plan: t.plan,
      status: t.status,
      phone: t.phone,
      createdAt: t.createdAt.toISOString(),
    };
  }

  @Post()
  async create(@Body(zodPipe({ body: createTenantSchema })) dto: CreateTenantDto) {
    const result = await this.tenants.createTenant(dto);
    return {
      tenant: { id: result.tenant.id, slug: result.tenant.slug, name: result.tenant.name, plan: result.tenant.plan },
      ownerUserId: result.ownerUserId,
      // Возвращается только когда пароль сгенерирован платформой.
      temporaryPassword: result.temporaryPassword,
    };
  }

  @Patch(':id/status')
  async setStatus(@Param('id') id: string, @Body(zodPipe({ body: tenantStatusSchema })) dto: TenantStatusDto) {
    if (dto.status === 'ACTIVE') return this.tenants.activate(id);
    if (dto.status === 'SUSPENDED') return this.tenants.suspend(id);
    return this.tenants.cancel(id);
  }

  @Patch(':id/plan')
  async changePlan(@Param('id') id: string, @Body(zodPipe({ body: tenantPlanSchema })) dto: TenantPlanDto) {
    return this.tenants.changePlan(id, dto.plan);
  }
}

/** Платформенный журнал аудита (SUPER_ADMIN). */
@Controller('platform/audit')
@Roles('SUPER_ADMIN')
export class PlatformAuditController {
  constructor(private readonly tenants: TenantsService) {}

  @Get()
  async list(@Query(zodPipe({ query: auditQuerySchema })) query: AuditQueryDto) {
    return this.tenants.listAuditLogs(query);
  }
}

/** Платформенные подписки (SUPER_ADMIN): список, смена статуса, продление (B-SA2). */
@Controller('platform/subscriptions')
@Roles('SUPER_ADMIN')
export class PlatformSubscriptionsController {
  constructor(private readonly tenants: TenantsService) {}

  @Get()
  async list() {
    return this.tenants.listSubscriptions();
  }

  /** Смена статуса подписки: даты периода не трогаются; CANCELLED ≠ отмена тенанта. */
  @Patch(':id/status')
  async setStatus(
    @Param('id', zodPipe({ param: uuidParamSchema })) id: string,
    @Body(zodPipe({ body: subscriptionStatusPatchSchema })) dto: SubscriptionStatusDto,
  ) {
    return this.tenants.changeSubscriptionStatus(id, dto.status);
  }

  /** Продление: +30д от max(now, currentPeriodEnd), ACTIVE + PENDING-инвойс периода. */
  @Post(':id/renew')
  async renew(@Param('id', zodPipe({ param: uuidParamSchema })) id: string) {
    return this.tenants.renewSubscription(id);
  }
}

/** Платформенные инвойсы (SUPER_ADMIN, B-SA2): список с фильтрами и пагинацией. */
@Controller('platform/invoices')
@Roles('SUPER_ADMIN')
export class PlatformInvoicesController {
  constructor(private readonly tenants: TenantsService) {}

  @Get()
  async list(@Query(zodPipe({ query: invoiceQuerySchema })) query: InvoiceQueryDto) {
    const { items, total } = await this.tenants.listInvoices(query);
    return { data: items, meta: pageMeta(query.page, query.pageSize, total) };
  }
}

/** Публичная инфа о точке для витрины (без авторизации). */
@Controller('tenant')
export class TenantPublicController {
  constructor(private readonly tenants: TenantsService) {}

  @Public()
  @Get('info')
  async info(@CurrentTenant() tenant: { id: string } | undefined) {
    return this.tenants.publicInfo(requireTenant(tenant).id);
  }
}

/** Настройки текущей точки ( TENANT_OWNER / MANAGER на запись ). */
@Controller('tenant/settings')
export class TenantSettingsController {
  constructor(private readonly tenants: TenantsService) {}

  @Get()
  async get(@CurrentTenant() tenant: { id: string } | undefined) {
    return this.tenants.getSettings(requireTenant(tenant).id);
  }

  @Patch()
  @Roles('TENANT_OWNER', 'MANAGER')
  async update(@CurrentTenant() tenant: { id: string } | undefined, @Body(zodPipe({ body: settingsPatchSchema })) dto: SettingsPatchDto) {
    return this.tenants.updateSettings(requireTenant(tenant).id, dto);
  }
}

function requireTenant(tenant: { id: string } | undefined): { id: string } {
  requireTenantId(tenant);
  return tenant!;
}