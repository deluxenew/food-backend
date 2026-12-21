/**
 * B-SA1 unit: платформенные DTO-схемы (zod) и LIKE-экранирование поиска.
 * Поведенческие инварианты (последний OWNER, refresh-семьи, temporaryPassword)
 * покрыты e2e test/e2e/platform-users.e2e-spec.ts на реальной БД.
 */
import { vi } from 'vitest';

vi.mock('../../database/connection', () => ({ db: {}, pool: { end: async () => {} } }));

import { describe, expect, it } from 'vitest';
import { likePattern } from './platform-users.service';
import {
  platformOwnerSchema,
  platformStaffInviteSchema,
  platformUserQuerySchema,
  platformUserRoleSchema,
  platformUserStatusSchema,
} from './dto/platform-users.dto';

describe('B-SA1: платформенные DTO-схемы', () => {
  it('likePattern экранирует метасимволы LIKE', () => {
    expect(likePattern('owner')).toBe('%owner%');
    expect(likePattern('50%')).toBe('%50\\%%');
    expect(likePattern('a_b')).toBe('%a\\_b%');
    expect(likePattern('c\\d')).toBe('%c\\\\d%');
  });

  it('query списка: дефолты пагинации и transform isActive', () => {
    expect(platformUserQuerySchema.parse({})).toMatchObject({ page: 1, pageSize: 20 });
    expect(platformUserQuerySchema.parse({ isActive: 'true' }).isActive).toBe(true);
    expect(platformUserQuerySchema.parse({ isActive: 'false' }).isActive).toBe(false);
    expect(platformUserQuerySchema.safeParse({ isActive: 'yes' }).success).toBe(false);
    expect(platformUserQuerySchema.safeParse({ pageSize: 101 }).success).toBe(false);
    // Фильтр role — любой значение enum user_role (в т.ч. SUPER_ADMIN/CUSTOMER).
    expect(platformUserQuerySchema.safeParse({ role: 'SUPER_ADMIN' }).success).toBe(true);
    expect(platformUserQuerySchema.safeParse({ role: 'NOPE' }).success).toBe(false);
    expect(platformUserQuerySchema.safeParse({ tenantId: 'not-uuid' }).success).toBe(false);
    expect(platformUserQuerySchema.safeParse({ search: 'x'.repeat(201) }).success).toBe(false);
  });

  it('тело role: SUPER_ADMIN/CUSTOMER платформой не выдаются', () => {
    expect(platformUserRoleSchema.parse({ role: 'MANAGER' }).role).toBe('MANAGER');
    expect(platformUserRoleSchema.safeParse({ role: 'SUPER_ADMIN' }).success).toBe(false);
    expect(platformUserRoleSchema.safeParse({ role: 'CUSTOMER' }).success).toBe(false);
    expect(platformUserRoleSchema.safeParse({}).success).toBe(false);
  });

  it('тело status: isActive — строгий boolean', () => {
    expect(platformUserStatusSchema.parse({ isActive: false }).isActive).toBe(false);
    expect(platformUserStatusSchema.safeParse({ isActive: 'false' }).success).toBe(false);
    expect(platformUserStatusSchema.safeParse({}).success).toBe(false);
  });

  it('тело owner: пароль опционален, email валиден', () => {
    expect(platformOwnerSchema.safeParse({ name: 'Владелец', email: 'o@e.local' }).success).toBe(true);
    expect(platformOwnerSchema.safeParse({ name: 'Владелец', email: 'o@e.local', password: 'short' }).success).toBe(false);
    expect(platformOwnerSchema.safeParse({ name: '', email: 'o@e.local' }).success).toBe(false);
    expect(platformOwnerSchema.safeParse({ name: 'Владелец', email: 'not-email' }).success).toBe(false);
  });

  it('кросс-тенантный инвайт: tenantId обязателен, контакт обязателен, роль без OWNER', () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    expect(platformStaffInviteSchema.safeParse({ tenantId: uuid, role: 'COURIER', email: 'c@e.local' }).success).toBe(true);
    expect(platformStaffInviteSchema.safeParse({ role: 'STAFF', email: 's@e.local' }).success).toBe(false);
    expect(platformStaffInviteSchema.safeParse({ tenantId: uuid, role: 'STAFF' }).success).toBe(false);
    expect(platformStaffInviteSchema.safeParse({ tenantId: uuid, role: 'OWNER', email: 'o@e.local' }).success).toBe(false);
    expect(platformStaffInviteSchema.safeParse({ tenantId: 'not-uuid', role: 'STAFF', phone: '+79991234567' }).success).toBe(false);
  });
});