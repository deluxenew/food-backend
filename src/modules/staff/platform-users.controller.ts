/**
 * Платформенное управление пользователями (B-SA1, SUPER_ADMIN): кросс-тенантный
 * список public.users, смена роли/статуса, создание owner для существующего
 * тенанта, кросс-тенантный инвайт персонала.
 * Контроллер живёт в staff-модуле: PasswordService/TokensService/StaffService
 * уже там (см. boundaries: StaffModule → AuthModule) — без циклов и правок allow-list.
 */
import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { pageMeta } from '../../common/dto/pagination.dto';
import { PlatformUsersService } from './platform-users.service';
import {
  platformOwnerSchema,
  platformStaffInviteSchema,
  platformUserQuerySchema,
  platformUserRoleSchema,
  platformUserStatusSchema,
  uuidParamSchema,
  type PlatformOwnerDto,
  type PlatformStaffInviteDto,
  type PlatformUserQueryDto,
  type PlatformUserRoleDto,
  type PlatformUserStatusDto,
} from './dto/platform-users.dto';

@Controller('platform')
@Roles('SUPER_ADMIN')
export class PlatformUsersController {
  constructor(private readonly users: PlatformUsersService) {}

  @Get('users')
  async list(@Query(zodPipe({ query: platformUserQuerySchema })) query: PlatformUserQueryDto) {
    const { items, total } = await this.users.list(query);
    return { data: items, meta: pageMeta(query.page, query.pageSize, total) };
  }

  @Patch('users/:id/role')
  async changeRole(
    @CurrentUser() actor: { id: string },
    @Param('id', zodPipe({ param: uuidParamSchema })) id: string,
    @Body(zodPipe({ body: platformUserRoleSchema })) dto: PlatformUserRoleDto,
  ) {
    return this.users.changeRole(id, dto.role, actor.id);
  }

  @Patch('users/:id/status')
  async setStatus(
    @CurrentUser() actor: { id: string },
    @Param('id', zodPipe({ param: uuidParamSchema })) id: string,
    @Body(zodPipe({ body: platformUserStatusSchema })) dto: PlatformUserStatusDto,
  ) {
    return this.users.setStatus(id, dto.isActive, actor.id);
  }

  /** Владелец для тенанта без owner (паритет owner-ветки POST /platform/tenants). */
  @Post('tenants/:id/owner')
  async createOwner(
    @Param('id', zodPipe({ param: uuidParamSchema })) id: string,
    @Body(zodPipe({ body: platformOwnerSchema })) dto: PlatformOwnerDto,
  ) {
    return this.users.createOwner(id, dto);
  }

  /** Кросс-тенантный инвайт персонала (принятие — существующий POST /tenant/staff/accept). */
  @Post('staff/invite')
  async inviteStaff(
    @CurrentUser() actor: { id: string },
    @Body(zodPipe({ body: platformStaffInviteSchema })) dto: PlatformStaffInviteDto,
  ) {
    return this.users.invite(dto, actor.id);
  }
}