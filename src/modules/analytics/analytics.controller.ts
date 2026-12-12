import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { RequireFeature } from '../../common/decorators/require-feature.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { requireTenantId } from '../../common/tenant-required';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { AnalyticsService } from './analytics.service';

const historyQuerySchema = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) });

@Controller('tenant/analytics')
@Roles('TENANT_OWNER', 'MANAGER')
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  /** Дневная история заказов точки. */
  @Get('orders')
  async ordersHistory(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Query(zodPipe({ query: historyQuerySchema })) query: { days: number },
  ) {
    return this.analytics.history(requireTenantId(tenant), query.days);
  }

  /** Расширенная аналитика (реклама и т.п.) — PREMIUM-фича. */
  @Get('extended')
  @RequireFeature('analytics_extended')
  async extended(@CurrentTenant() tenant: { id: string } | undefined) {
    const tenantId = requireTenantId(tenant);
    return { orders: await this.analytics.history(tenantId, 90) };
  }
}

/** Платформа: сводка по всем тенантам. */
@Controller('platform/analytics')
@Roles('SUPER_ADMIN')
export class PlatformAnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @Get()
  async summary() {
    return this.analytics.platformSummary();
  }
}