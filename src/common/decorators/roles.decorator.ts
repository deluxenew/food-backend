import { SetMetadata } from '@nestjs/common';

export const ROLES_KEY = 'auth:roles';

/** Декларативная матрица ролей: @Roles('TENANT_OWNER', 'MANAGER'). */
export const Roles = (...roles: string[]): ReturnType<typeof SetMetadata> => SetMetadata(ROLES_KEY, roles);