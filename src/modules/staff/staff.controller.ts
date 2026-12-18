import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { requireTenantId } from '../../common/tenant-required';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { StaffService } from './staff.service';
import {
  staffAcceptSchema,
  staffInviteSchema,
  staffRoleSchema,
  type StaffAcceptDto,
  type StaffInviteDto,
  type StaffRoleDto,
} from './dto/staff.dto';

/** Управление персоналом точки: OWNER — мутации, MANAGER — только чтение. */
@Controller('tenant/staff')
export class StaffController {
  constructor(private readonly staff: StaffService) {}

  @Get()
  @Roles('TENANT_OWNER', 'MANAGER')
  async list(@CurrentTenant() tenant: { id: string } | undefined) {
    return this.staff.list(requireTenantId(tenant));
  }

  @Post('invite')
  @Roles('TENANT_OWNER')
  async invite(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string },
    @Body(zodPipe({ body: staffInviteSchema })) dto: StaffInviteDto,
  ) {
    return this.staff.invite(requireTenantId(tenant), dto, user.id);
  }

  /** Принятие инвайта: важно без авторизации (приглашённый ещё не пользователь). */
  @Public()
  @Post('accept')
  async accept(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Body(zodPipe({ body: staffAcceptSchema })) dto: StaffAcceptDto,
  ) {
    return this.staff.accept(requireTenantId(tenant), dto);
  }

  @Patch(':id/role')
  @Roles('TENANT_OWNER')
  async changeRole(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id') id: string,
    @Body(zodPipe({ body: staffRoleSchema })) dto: StaffRoleDto,
  ) {
    return this.staff.changeRole(requireTenantId(tenant), id, dto.role);
  }

  @Post(':id/deactivate')
  @Roles('TENANT_OWNER')
  async deactivate(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string },
    @Param('id') id: string,
  ) {
    return this.staff.setActive(requireTenantId(tenant), id, false, user.id);
  }

  @Post(':id/reactivate')
  @Roles('TENANT_OWNER')
  async reactivate(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string },
    @Param('id') id: string,
  ) {
    return this.staff.setActive(requireTenantId(tenant), id, true, user.id);
  }
}
