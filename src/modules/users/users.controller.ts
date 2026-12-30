import { Controller, Get } from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import {
  UsersTenantsService,
  type AuthUserRef,
  type UserTenantDto,
} from './users-tenants.service';

/**
 * Точки текущего пользователя.
 *
 * Роут намеренно не требует X-Tenant-Slug: он вызывается ДО выбора точки
 * (умный выбор / переключатель во Flutter). JwtAuthGuard глобальный —
 * без токена ответ 401; @Roles перечисляет все аутентифицированные роли,
 * а матрицу списка по ролям реализует UsersTenantsService.
 */
@Controller('users')
export class UsersController {
  constructor(private readonly usersTenants: UsersTenantsService) {}

  @Get('me/tenants')
  @Roles('SUPER_ADMIN', 'TENANT_OWNER', 'MANAGER', 'STAFF', 'COURIER', 'CUSTOMER')
  async myTenants(@CurrentUser() user: AuthUserRef): Promise<UserTenantDto[]> {
    return this.usersTenants.listForUser(user);
  }
}
