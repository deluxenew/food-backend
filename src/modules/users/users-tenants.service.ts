import { Injectable } from '@nestjs/common';
import {
  UsersTenantsRepository,
  type TenantMembershipRow,
} from './users-tenants.repository';

/** Минимальный аутентифицированный пользователь из request-контекста (JWT). */
export interface AuthUserRef {
  id: string;
  role: string;
  tenantId: string | null;
}

/** Элемент ответа GET /users/me/tenants: точка + роль пользователя в ней. */
export interface UserTenantDto {
  id: string;
  slug: string;
  name: string;
  /** Роль пользователя в этом тенанте (в текущей одноточечной модели — его глобальная роль). */
  role: string;
}

/** Роли персонала, привязанные к точке (users.tenant_id NOT NULL). */
const TENANT_STAFF_ROLES = new Set<string>([
  'TENANT_OWNER',
  'MANAGER',
  'STAFF',
  'COURIER',
]);

/**
 * Список точек, доступных пользователю.
 *
 * Матрица (см. задачу и docs/multi-tenancy):
 * - SUPER_ADMIN — все тенанты платформы;
 * - TENANT_OWNER/MANAGER/STAFF/COURIER — точка, в которой они работают
 *   (users.tenant_id; в текущей схеме она одна);
 * - CUSTOMER — пусто: заказы клиента живут в tenant-схеме, а клиентский
 *   переключатель точек во Flutter не используется. Опциональное обогащение
 *   «точками с заказами» через withTenantTx остаётся на будущее.
 *
 * Когда появится таблица membership (множественные точки на пользователя),
 * этот сервис — единственное место, где изменится выборка; контракт ответа
 * и клиентский парсинг (`{id,slug,name,role}`) уже готовы.
 */
@Injectable()
export class UsersTenantsService {
  constructor(private readonly tenants: UsersTenantsRepository) {}

  async listForUser(user: AuthUserRef): Promise<UserTenantDto[]> {
    if (user.role === 'SUPER_ADMIN') {
      const all = await this.tenants.listAllTenants();
      return all.map((tenant) => this.withRole(tenant, 'SUPER_ADMIN'));
    }

    if (user.role === 'CUSTOMER') {
      return [];
    }

    if (!TENANT_STAFF_ROLES.has(user.role) || !user.tenantId) {
      return [];
    }

    const tenant = await this.tenants.findTenantById(user.tenantId);
    if (!tenant) {
      return [];
    }
    return [this.withRole(tenant, user.role)];
  }

  private withRole(tenant: TenantMembershipRow, role: string): UserTenantDto {
    return { id: tenant.id, slug: tenant.slug, name: tenant.name, role };
  }
}
