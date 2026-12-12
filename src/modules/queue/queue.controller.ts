import { Controller, Get, Param, Post } from '@nestjs/common';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { RequireFeature } from '../../common/decorators/require-feature.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { requireTenantId } from '../../common/tenant-required';
import { QueueService } from './queue.service';

const STAFF_ROLES = ['TENANT_OWNER', 'MANAGER', 'STAFF'] as const;

/** Очередь кухни — фича плана BASIC+. */
@Controller('tenant/queue')
@RequireFeature('queue')
@Roles(...STAFF_ROLES)
export class QueueController {
  constructor(private readonly queue: QueueService) {}

  @Get()
  async get(@CurrentTenant() tenant: { id: string } | undefined) {
    return this.queue.getQueue(requireTenantId(tenant));
  }

  @Post('recompute')
  async recompute(@CurrentTenant() tenant: { id: string } | undefined) {
    return this.queue.recompute(requireTenantId(tenant));
  }

  @Post(':orderId/advance')
  async advance(@CurrentTenant() tenant: { id: string } | undefined, @Param('orderId') orderId: string) {
    return this.queue.advanceOrder(requireTenantId(tenant), orderId);
  }

  @Post(':orderId/complete')
  async complete(@CurrentTenant() tenant: { id: string } | undefined, @Param('orderId') orderId: string) {
    return this.queue.completeOrder(requireTenantId(tenant), orderId);
  }
}