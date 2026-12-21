import { Controller, Get } from '@nestjs/common';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { requireTenantId } from '../../common/tenant-required';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { LoyaltyService } from './loyalty.service';

/** R2.1a: лояльность клиента — только CUSTOMER, только своя карточка. */
@Controller('client')
@Roles('CUSTOMER')
export class LoyaltyController {
  constructor(private readonly loyalty: LoyaltyService) {}

  @Get('loyalty')
  async my(@CurrentTenant() tenant: { id: string } | undefined, @CurrentUser() user: { id: string } | undefined) {
    if (!user?.id) throw new AppError(ErrorCode.UNAUTHORIZED, 'Требуется авторизация');
    return this.loyalty.getMyLoyalty(requireTenantId(tenant), user.id);
  }
}
