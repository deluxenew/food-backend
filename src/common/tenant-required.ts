import { AppError, ErrorCode } from './errors/app-error';

/** Tenant из request context; 404 если middleware не разрешил тенант. */
export function requireTenantId(tenant: { id: string } | undefined): string {
  if (!tenant) {
    throw new AppError(ErrorCode.TENANT_NOT_FOUND, 'Тенант не разрешён для запроса');
  }
  return tenant.id;
}