/**
 * Юнит: вход через экран конкретной роли (expectedRole в loginSchema).
 * Покрывает: все 6 ролей из public.users.role, 403 FORBIDDEN при несовпадении
 * (токены не выдаются, lastLoginAt не обновляется), проверка ПОСЛЕ пароля
 * (неверный пароль → 401 даже при совпадении роли), обратная совместимость
 * без expectedRole, 422 на неизвестной роли.
 * Внешние зависимости замоканы — инфраструктура не нужна.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';
import { expectedRoleSchema, loginSchema } from './dto/auth.dto';
import { AppError, ErrorCode } from '../../common/errors/app-error';

const mocks = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  verifyResult: true,
  touchCalls: [] as string[],
  issueCalls: [] as Array<{ userId: string; role: string }>,
}));

vi.mock('../../database/connection', () => ({ db: {}, pool: { end: async () => {} } }));
vi.mock('../../database/with-tenant-tx', () => ({ withTenantTx: async (_id: string, fn: (tx: unknown) => Promise<unknown>) => fn({}) }));
vi.mock('../../common/interceptors/audit.interceptor', () => ({
  AuditInterceptor: class {},
  recordAudit: async () => {},
}));
vi.mock('../../common/context/request-context', () => ({
  requestContext: { requestId: () => 'req-1' },
}));
vi.mock('./customer-card', () => ({
  upsertCustomerCard: async () => {},
  assertCustomerCardPhoneFree: async () => {},
  syncCustomerCardInTx: async () => {},
}));
vi.mock('./password.service', () => ({ PasswordService: class {} }));
vi.mock('./tokens.service', () => ({ TokensService: class {} }));
vi.mock('./users.repository', () => ({ UsersRepository: class {} }));
vi.mock('../tenants/tenants.service', () => ({ TenantsService: class {} }));
vi.mock('./login-bruteforce', () => ({
  loginFailureIdentifier: (dto: { email?: string; phone?: string }) =>
    dto.email ? `email:${dto.email.toLowerCase()}` : `phone:${dto.phone ?? ''}`,
  isLoginLocked: async () => false,
  registerLoginFailure: async () => ({ failures: 1, locked: false }),
  clearLoginFailures: async () => {},
}));

function makeService(): AuthService {
  const users = {
    findByEmail: async () => mocks.row,
    findByPhone: async () => mocks.row,
    touchLogin: async (id: string) => {
      mocks.touchCalls.push(id);
    },
    getTenantSlug: async () => 'demo-shaurma',
  };
  const password = {
    verify: async () => mocks.verifyResult,
  };
  const tokens = {
    issuePair: async (user: { id: string; role: string }) => {
      mocks.issueCalls.push({ userId: user.id, role: user.role });
      return { accessToken: 'access', refreshToken: 'refresh' };
    },
  };
  return new AuthService(users as never, password as never, tokens as never, {} as never, {} as never);
}

function row(role: string): Record<string, unknown> {
  return {
    id: 'user-1',
    email: 'user@demo.local',
    phone: '+79001234567',
    passwordHash: 'scrypt$32768$8$1$salt$hash',
    avatarUrl: null,
    name: 'Тест',
    role,
    tenantId: 'tenant-1',
    isActive: true,
  };
}

const META = { userAgent: 'test', ip: '127.0.0.1' };

beforeEach(() => {
  mocks.row = null;
  mocks.verifyResult = true;
  mocks.touchCalls = [];
  mocks.issueCalls = [];
});

describe('expectedRole — ролевой экран входа', () => {
  it('loginSchema принимает ровно 6 ролей из public.users.role и отклоняет неизвестную', () => {
    expect(expectedRoleSchema.options).toEqual([
      'SUPER_ADMIN',
      'TENANT_OWNER',
      'MANAGER',
      'STAFF',
      'COURIER',
      'CUSTOMER',
    ]);
    expect(() => loginSchema.parse({ email: 'a@b.local', password: 'x', expectedRole: 'HACKER' })).toThrow();
  });

  it.each(expectedRoleSchema.options)('вход с совпадающей ролью %s выдаёт пару токенов', async (role) => {
    mocks.row = row(role);
    const res = await makeService().login(
      { email: 'user@demo.local', password: 'ChangeMe123!', expectedRole: role },
      META,
    );
    expect(mocks.issueCalls).toEqual([{ userId: 'user-1', role }]);
    expect(mocks.touchCalls).toEqual(['user-1']);
    expect(res.user.role).toBe(role);
  });

  it('несовпадение роли → 403 FORBIDDEN, токены не выдаются и lastLoginAt не меняется', async () => {
    mocks.row = row('STAFF');
    let caught: unknown;
    try {
      await makeService().login(
        { email: 'user@demo.local', password: 'ChangeMe123!', expectedRole: 'TENANT_OWNER' },
        META,
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe(ErrorCode.FORBIDDEN);
    expect((caught as AppError).httpStatus).toBe(403);
    expect(mocks.issueCalls).toEqual([]);
    expect(mocks.touchCalls).toEqual([]);
  });

  it('неверный пароль → 401, даже если роль совпадает', async () => {
    mocks.row = row('COURIER');
    mocks.verifyResult = false;
    await expect(
      makeService().login(
        { email: 'user@demo.local', password: 'wrong', expectedRole: 'COURIER' },
        META,
      ),
    ).rejects.toMatchObject({ code: ErrorCode.UNAUTHORIZED });
    expect(mocks.issueCalls).toEqual([]);
  });

  it('без expectedRole — легаси-вход работает (обратная совместимость)', async () => {
    mocks.row = row('MANAGER');
    const res = await makeService().login({ email: 'user@demo.local', password: 'ChangeMe123!' }, META);
    expect(mocks.issueCalls).toEqual([{ userId: 'user-1', role: 'MANAGER' }]);
    expect(res.user.role).toBe('MANAGER');
  });
});
