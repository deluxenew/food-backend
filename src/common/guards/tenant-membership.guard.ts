import { Injectable, type ExecutionContext } from '@nestjs/common';
import { AppError, ErrorCode } from '../errors/app-error';
import { requestContext } from '../context/request-context';

/**
 * Пользователь привязан к своему тенанту; чужой X-Tenant-Slug при своём JWT → 403.
 * SUPER_ADMIN обходит проверку membership, но тенант всё равно должен быть резолвен.
 */
@Injectable()
export class TenantMembershipGuard {
  canActivate(_context: ExecutionContext): boolean {
    const tenant = requestContext.tenant();
    if (!tenant) return true; // не тенантовый роут

    if (tenant.status === 'SUSPENDED') {
      const user = requestContext.user();
      if (user?.role !== 'SUPER_ADMIN') {
        throw new AppError(ErrorCode.TENANT_SUSPENDED, 'Тенант приостановлен');
      }
    }

    const user = requestContext.user();
    if (!user) return true; // публичные тенантовые роуты (меню, создание заказа)
    if (user.role === 'SUPER_ADMIN') return true;

    if (user.tenantId !== tenant.id) {
      throw new AppError(ErrorCode.FORBIDDEN, 'Пользователь не является участником тенанта', {
        required: 'X-Tenant-Slug должен соответствовать точке пользователя',
      });
    }
    return true;
  }
}