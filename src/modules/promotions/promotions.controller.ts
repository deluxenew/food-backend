import { Body, Controller, Get, Post } from '@nestjs/common';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { requireTenantId } from '../../common/tenant-required';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { PromotionsService } from './promotions.service';
import {
  promoCreateSchema,
  promoValidateSchema,
  type PromoCreateDto,
  type PromoValidateDto,
} from './promotions.dto';

/**
 * Промо-акции точки. Префикс `/tenant/promotions` входит в
 * TenantResolutionMiddleware — X-Tenant-Slug обязателен.
 * `validate` публичный (корзина гостя/клиента), управление — owner/manager.
 */
@Controller('tenant/promotions')
export class PromotionsController {
  constructor(private readonly promotions: PromotionsService) {}

  @Post()
  @Roles('TENANT_OWNER', 'MANAGER')
  create(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Body(zodPipe({ body: promoCreateSchema })) dto: PromoCreateDto,
  ) {
    return this.promotions.create(requireTenantId(tenant), dto);
  }

  @Get()
  @Roles('TENANT_OWNER', 'MANAGER')
  list(@CurrentTenant() tenant: { id: string } | undefined) {
    return this.promotions.list(requireTenantId(tenant));
  }

  @Post('validate')
  @Public()
  validate(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Body(zodPipe({ body: promoValidateSchema })) dto: PromoValidateDto,
  ) {
    return this.promotions.quote(
      requireTenantId(tenant),
      dto.code,
      dto.subtotalKopecks,
      dto.deliveryFeeKopecks,
    );
  }
}
