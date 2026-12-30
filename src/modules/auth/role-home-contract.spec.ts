import { describe, expect, it } from 'vitest';
import { userRoleEnum } from '../../database/schema/public/users';

/**
 * Межклиентский контракт домов после входа (food/AGENTS.md,
 * раздел «Контракт ролевых домов»).
 *
 * Backend — JSON API и НЕ выдаёт post-login redirect: login/me возвращают
 * `user.role`, а конкретный дом выбирают клиенты (Flutter roleHomeRoute,
 * Nuxt role-home-contract). Поэтому на backend стороне контракта мы
 * фиксируем ровно словарь ролей и каноническую зону каждой роли — чтобы
 * добавление/переименование роли не расходилось с клиентскими картами.
 */

const ROLE_HOME_ZONE = {
  SUPER_ADMIN: 'platform',
  TENANT_OWNER: 'tenant_storefront_settings',
  MANAGER: 'tenant_storefront_settings',
  STAFF: 'tenant_orders',
  COURIER: 'courier',
  CUSTOMER: 'storefront',
} as const;

type ContractRole = keyof typeof ROLE_HOME_ZONE;

describe('Контракт ролевых домов между клиентами (backend)', () => {
  it('enum user_role точно совпадает с ролями контракта (без дрейфа)', () => {
    expect([...userRoleEnum.enumValues].sort()).toEqual(
      (Object.keys(ROLE_HOME_ZONE) as string[]).sort(),
    );
  });

  it.each(Object.entries(ROLE_HOME_ZONE))(
    'роль %s имеет каноническую домашнюю зону %s',
    (role, zone) => {
      expect(userRoleEnum.enumValues).toContain(role);
      expect(zone).toBeTruthy();
    },
  );

  it('STAFF разведён с MANAGER: заказы точки vs витрина+настройки', () => {
    expect(ROLE_HOME_ZONE.STAFF).toBe('tenant_orders');
    expect(ROLE_HOME_ZONE.MANAGER).toBe('tenant_storefront_settings');
    expect(ROLE_HOME_ZONE.TENANT_OWNER).toBe('tenant_storefront_settings');
  });

  it('специальные зоны: SUPER_ADMIN → platform, COURIER → courier, CUSTOMER → storefront', () => {
    expect(ROLE_HOME_ZONE.SUPER_ADMIN).toBe('platform');
    expect(ROLE_HOME_ZONE.COURIER).toBe('courier');
    expect(ROLE_HOME_ZONE.CUSTOMER).toBe('storefront');
  });

  it('все роли контракта — валидные значения enum БД', () => {
    for (const role of Object.keys(ROLE_HOME_ZONE) as ContractRole[]) {
      expect(userRoleEnum.enumValues).toContain(role);
    }
  });
});
