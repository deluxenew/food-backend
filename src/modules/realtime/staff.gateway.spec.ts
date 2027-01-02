/**
 * Юнит: T11 — handshake /staff: роль персонала + ACTIVE-тенант.
 * db/redis — in-memory фейки (реальная PostgreSQL/Redis не нужна).
 *
 * Покрывает: валидный JWT персонала + ACTIVE-тенант → контекст;
 * тенант не ACTIVE / строки нет → отказ (персонал приостановленной точки
 * не подключается — зеркало проверки /client); невалидный JWT /
 * не-персональная роль / отсутствие токена → отказ без похода в БД.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Socket } from 'socket.io';
import { JwtService } from '@nestjs/jwt';

const dbSelect = vi.hoisted(() => vi.fn());

vi.mock('../../database/connection', () => ({ db: { select: dbSelect }, pool: { end: async () => {} } }));
vi.mock('../../database/redis', () => ({
  redis: { duplicate: () => ({ on: () => {} }) },
  redisSubscriber: { on: () => {} },
  closeRedis: async () => {},
}));

import { StaffGateway } from './staff.gateway';
import type { ConnectionRegistry } from './connection-registry';
import type { ClientGateway } from './client.gateway';
import type { AuthenticatedContext } from './realtime.gateway';
import type { JwtPayloadShape } from '../../common/decorators/public.decorator';

/** Результат запроса тенанта: select().from().where().limit() → [row]. */
function mockTenantRow(row: { id: string; status: string } | undefined): void {
  dbSelect.mockReturnValue({
    from: () => ({
      where: () => ({
        limit: async () => (row ? [row] : []),
      }),
    }),
  });
}

function socketWithToken(token: string | undefined): Socket {
  return { handshake: { auth: token === undefined ? {} : { token } } } as Socket;
}

const PAYLOAD: JwtPayloadShape = {
  sub: 'user-1',
  role: 'MANAGER',
  tenantId: 'tenant-1',
  email: 'manager@demo.local',
};

function makeGateway(payload: JwtPayloadShape = PAYLOAD, verifyThrows = false): StaffGateway {
  const jwt = {
    verify: verifyThrows
      ? () => {
          throw new Error('invalid token');
        }
      : () => payload,
  };
  const registry = { register: vi.fn(), unregister: vi.fn() };
  return new StaffGateway(
    registry as unknown as ConnectionRegistry,
    jwt as unknown as JwtService,
    {} as unknown as ClientGateway,
  );
}

/** authenticate — protected метод гейтвея; вызываем через узкий интерфейс контракта. */
function authenticate(gateway: StaffGateway, socket: Socket): Promise<AuthenticatedContext | null> {
  return (gateway as unknown as { authenticate(socket: Socket): Promise<AuthenticatedContext | null> }).authenticate(socket);
}

describe('staff.gateway handshake (T11)', () => {
  beforeEach(() => {
    dbSelect.mockReset();
  });

  it('валидный JWT персонала + ACTIVE-тенант → контекст', async () => {
    mockTenantRow({ id: 'tenant-1', status: 'ACTIVE' });
    const ctx = await authenticate(makeGateway(), socketWithToken('tok'));
    expect(ctx).toEqual({
      tenantId: 'tenant-1',
      role: 'MANAGER',
      userId: 'user-1',
      email: 'manager@demo.local',
      emailVerified: false,
      orderId: null,
    });
  });

  it('тенант SUSPENDED → отказ (персонал приостановленной точки не подключается)', async () => {
    mockTenantRow({ id: 'tenant-1', status: 'SUSPENDED' });
    expect(await authenticate(makeGateway(), socketWithToken('tok'))).toBeNull();
  });

  it('строки тенанта нет → отказ', async () => {
    mockTenantRow(undefined);
    expect(await authenticate(makeGateway(), socketWithToken('tok'))).toBeNull();
  });

  it('невалидный JWT → отказ', async () => {
    mockTenantRow({ id: 'tenant-1', status: 'ACTIVE' });
    expect(await authenticate(makeGateway(undefined, true), socketWithToken('bad'))).toBeNull();
  });

  it('не-персональная роль (CUSTOMER) → отказ, БД не дёргается', async () => {
    mockTenantRow({ id: 'tenant-1', status: 'ACTIVE' });
    expect(await authenticate(makeGateway({ ...PAYLOAD, role: 'CUSTOMER' }), socketWithToken('tok'))).toBeNull();
    expect(dbSelect).not.toHaveBeenCalled();
  });

  it('нет токена в handshake → отказ', async () => {
    expect(await authenticate(makeGateway(), socketWithToken(undefined))).toBeNull();
  });
});