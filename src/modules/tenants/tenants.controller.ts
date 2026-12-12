import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { paginationQuerySchema, pageMeta } from '../../common/dto/pagination.dto';
import { requireTenantId } from '../../common/tenant-required';
import { TenantsService } from './tenants.service';
import {
  createTenantSchema,
  settingsPatchSchema,
  tenantPlanSchema,
  tenantStatusSchema,
  type CreateTenantDto,
  type SettingsPatchDto,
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
        createdAt: t.createdAt.toISOString(),
      })),
      meta: pageMeta(query.page, query.pageSize, total),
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