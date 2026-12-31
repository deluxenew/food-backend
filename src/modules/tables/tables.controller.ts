import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { requireTenantId } from '../../common/tenant-required';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { TablesService } from './tables.service';

const createTableSchema = z.object({
  label: z.string().trim().min(1).max(40),
  seats: z.coerce.number().int().min(1).max(100).nullable().optional(),
});

/**
 * Столы и QR-заказ. Префикс `/tenant/tables` резолвится middleware.
 * QR-разрешение публичное (гость сканирует код); управление — owner/manager.
 */
@Controller('tenant/tables')
export class TablesController {
  constructor(private readonly tables: TablesService) {}

  @Get()
  @Roles('TENANT_OWNER', 'MANAGER')
  list(@CurrentTenant() tenant: { id: string } | undefined) {
    return this.tables.list(requireTenantId(tenant));
  }

  @Post()
  @Roles('TENANT_OWNER', 'MANAGER')
  create(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Body(zodPipe({ body: createTableSchema })) body: z.infer<typeof createTableSchema>,
  ) {
    return this.tables.create(requireTenantId(tenant), body);
  }

  @Post(':id/regenerate')
  @Roles('TENANT_OWNER', 'MANAGER')
  regenerate(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id') id: string,
  ) {
    return this.tables.regenerateToken(requireTenantId(tenant), id);
  }

  @Public()
  @Get('qr/:token')
  resolveQr(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('token') token: string,
  ) {
    return this.tables.resolveByToken(requireTenantId(tenant), token);
  }
}
