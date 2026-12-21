import { z } from 'zod';
import { paginationQuerySchema } from '../../../common/dto/pagination.dto';
import { staffInviteSchema } from './staff.dto';

/** UUID-параметр :id — иначе невалидный uuid уходит в PG и даёт 500. */
export const uuidParamSchema = z.string().uuid();

/**
 * ?isActive=true|false: z.coerce.boolean превратил бы 'false' в true,
 * поэтому явный enum-transform.
 */
const isActiveQuerySchema = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true')
  .optional();

/** Список пользователей всех тенантов: фильтры + пагинация (контракт B-SA1). */
export const platformUserQuerySchema = paginationQuerySchema.extend({
  tenantId: z.string().uuid().optional(),
  role: z.enum(['SUPER_ADMIN', 'TENANT_OWNER', 'MANAGER', 'STAFF', 'COURIER', 'CUSTOMER']).optional(),
  isActive: isActiveQuerySchema,
  search: z.string().max(200).optional(),
});

/** Платформенные роли: SUPER_ADMIN/CUSTOMER не выдаются (контракт B-SA1). */
export const platformUserRoleSchema = z.object({
  role: z.enum(['TENANT_OWNER', 'MANAGER', 'STAFF', 'COURIER']),
});

export const platformUserStatusSchema = z.object({
  isActive: z.boolean(),
});

/** Создание владельца существующего тенанта (паритет owner-полей POST /platform/tenants). */
export const platformOwnerSchema = z.object({
  name: z.string().min(1).max(200),
  email: z.string().email().max(200),
  password: z.string().min(8).max(200).optional(),
});

/** Кросс-тенантный инвайт персонала: tenant-схема инвайта + tenantId (B-SA1). */
export const platformStaffInviteSchema = staffInviteSchema.extend({
  tenantId: z.string().uuid(),
});

export type PlatformUserQueryDto = z.infer<typeof platformUserQuerySchema>;
export type PlatformUserRoleDto = z.infer<typeof platformUserRoleSchema>;
export type PlatformUserStatusDto = z.infer<typeof platformUserStatusSchema>;
export type PlatformOwnerDto = z.infer<typeof platformOwnerSchema>;
export type PlatformStaffInviteDto = z.infer<typeof platformStaffInviteSchema>;