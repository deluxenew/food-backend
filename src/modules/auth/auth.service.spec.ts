/**
 * Юнит: AuthService.updateProfile (B1, PATCH /auth/me) + profileUpdateSchema.
 * Покрывает: белый список полей (role/tenantId/passwordHash/isActive не
 * принимаются), гейт currentPassword при смене email/phone у аккаунта С паролем
 * (отсутствующий/неверный → 401), passwordless-гость без пароля, name-only без
 * пароля, глобальная уникальность email/phone (чужой id → 409 с details.field),
 * нормализация phone/trim email, аудит profile.updated (без хеша), hasPassword
 * в UserResponse, пустой dto → 422 на уровне схемы.
 * Все внешние зависимости замоканы — инфраструктура не нужна.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';
import { profileUpdateSchema } from './dto/auth.dto';
import { AppError, ErrorCode } from '../../common/errors/app-error';

const mocks = vi.hoisted(() => ({
  /** Строка public.users для findById (null — пользователь не найден). */
  userRow: null as Record<string, unknown> | null,
  /** Результат findByEmail (занятость email). */
  emailRow: null as Record<string, unknown> | null,
  /** Результат findByPhone (занятость phone). */
  phoneRow: null as Record<string, unknown> | null,
  /** Строка, возвращаемая updateProfile. */
  updatedRow: null as Record<string, unknown> | null,
  updateCalls: [] as Array<{ id: string; values: Record<string, unknown> }>,
  verifyResult: true,
  verifyCalls: [] as Array<{ password: string; hash: string }>,
  auditEntries: [] as Array<Record<string, unknown>>,
  tenantSlug: 'demo-shaurma',
}));

vi.mock('../../database/connection', () => ({ db: {}, pool: { end: async () => {} } }));
vi.mock('../../common/interceptors/audit.interceptor', () => ({
  AuditInterceptor: class {},
  recordAudit: (entry: Record<string, unknown>) => {
    mocks.auditEntries.push(entry);
    return Promise.resolve();
  },
}));
vi.mock('../../common/context/request-context', () => ({
  requestContext: { requestId: () => 'req-1' },
}));
vi.mock('./password.service', () => ({ PasswordService: class {} }));
vi.mock('./tokens.service', () => ({ TokensService: class {} }));
vi.mock('./users.repository', () => ({ UsersRepository: class {} }));
vi.mock('../tenants/tenants.service', () => ({ TenantsService: class {} }));

/** Строка public.users (UserRow) с переопределениями. */
function userRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'user-1',
    email: 'ivan@example.com',
    phone: '+79001234567',
    passwordHash: 'scrypt$32768$8$1$salt$hash',
    name: 'Иван',
    role: 'CUSTOMER',
    tenantId: 'tenant-1',
    isActive: true,
    ...overrides,
  };
}

function makeService(): AuthService {
  const users = {
    findById: async () => mocks.userRow,
    findByEmail: async () => mocks.emailRow,
    findByPhone: async () => mocks.phoneRow,
    updateProfile: async (id: string, values: Record<string, unknown>) => {
      mocks.updateCalls.push({ id, values });
      return mocks.updatedRow;
    },
    getTenantSlug: async () => mocks.tenantSlug,
    getTenantPlan: async () => null,
  };
  const password = {
    hash: async (p: string) => `hashed:${p}`,
    verify: async (p: string, h: string) => {
      mocks.verifyCalls.push({ password: p, hash: h });
      return mocks.verifyResult;
    },
  };
  return new AuthService(users as never, password as never, {} as never, {} as never);
}

/** Ожидание AppError с возвратом ошибки для проверки code/httpStatus/details. */
async function expectAppError(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (e) {
    expect(e).toBeInstanceOf(AppError);
    return e as AppError;
  }
  throw new Error('Ожидался AppError, но запрос не упал');
}

beforeEach(() => {
  mocks.userRow = null;
  mocks.emailRow = null;
  mocks.phoneRow = null;
  mocks.updatedRow = null;
  mocks.updateCalls = [];
  mocks.verifyResult = true;
  mocks.verifyCalls = [];
  mocks.auditEntries = [];
});

describe('profileUpdateSchema', () => {
  it('пустой объект → невалиден («Нечего обновлять»)', () => {
    expect(profileUpdateSchema.safeParse({}).success).toBe(false);
  });

  it('только currentPassword → невалиден (нечего обновлять)', () => {
    expect(profileUpdateSchema.safeParse({ currentPassword: 'secret' }).success).toBe(false);
  });

  it('unknown-поля strip-ятся: role не попадает в результат', () => {
    const parsed = profileUpdateSchema.safeParse({ name: 'Новое имя', role: 'SUPER_ADMIN' });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).not.toHaveProperty('role');
  });

  it('name/email/phone валидируются по формату', () => {
    expect(profileUpdateSchema.safeParse({ name: '' }).success).toBe(false);
    expect(profileUpdateSchema.safeParse({ email: 'not-an-email' }).success).toBe(false);
    expect(profileUpdateSchema.safeParse({ phone: 'abc' }).success).toBe(false);
    expect(profileUpdateSchema.safeParse({ phone: '+79001234567' }).success).toBe(true);
  });
});

describe('AuthService.updateProfile (B1)', () => {
  it('name-only у аккаунта С паролем — без currentPassword; payload только name', async () => {
    const before = userRow();
    mocks.userRow = before;
    mocks.updatedRow = userRow({ name: 'Новое имя' });

    const res = await makeService().updateProfile('user-1', { name: 'Новое имя' });

    expect(mocks.verifyCalls).toHaveLength(0);
    expect(mocks.updateCalls).toEqual([{ id: 'user-1', values: { name: 'Новое имя' } }]);
    expect(res.user.name).toBe('Новое имя');
    expect(res.user.hasPassword).toBe(true);
  });

  it('смена email у аккаунта С паролем без currentPassword → 401 UNAUTHORIZED', async () => {
    mocks.userRow = userRow();

    const err = await expectAppError(
      makeService().updateProfile('user-1', { email: 'new@example.com' }),
    );
    expect(err.code).toBe(ErrorCode.UNAUTHORIZED);
    expect(err.httpStatus).toBe(401);
    expect(mocks.updateCalls).toHaveLength(0);
  });

  it('смена email с неверным currentPassword → 401 UNAUTHORIZED (verify через PasswordService)', async () => {
    mocks.userRow = userRow();
    mocks.verifyResult = false;

    const err = await expectAppError(
      makeService().updateProfile('user-1', { email: 'new@example.com', currentPassword: 'wrong' }),
    );
    expect(err.code).toBe(ErrorCode.UNAUTHORIZED);
    expect(mocks.verifyCalls).toEqual([{ password: 'wrong', hash: 'scrypt$32768$8$1$salt$hash' }]);
    expect(mocks.updateCalls).toHaveLength(0);
  });

  it('смена email с верным currentPassword → успех; payload содержит email', async () => {
    mocks.userRow = userRow();
    mocks.updatedRow = userRow({ email: 'new@example.com' });

    const res = await makeService().updateProfile('user-1', {
      email: 'new@example.com',
      currentPassword: 'secret',
    });

    expect(mocks.verifyCalls).toHaveLength(1);
    expect(mocks.updateCalls).toEqual([{ id: 'user-1', values: { email: 'new@example.com' } }]);
    expect(res.user.email).toBe('new@example.com');
  });

  it('passwordless-гость меняет email/phone без пароля; phone нормализуется', async () => {
    const guest = userRow({ passwordHash: null, email: null, phone: '+79001234567' });
    mocks.userRow = guest;
    mocks.updatedRow = userRow({ passwordHash: null, email: 'guest@example.com', phone: '+79005550011' });

    const res = await makeService().updateProfile('user-1', {
      email: ' guest@example.com ', // trim
      phone: '+7 (900) 555-00-11', // normalizePhone: пробелы/скобки/дефис убраны
    });

    expect(mocks.verifyCalls).toHaveLength(0);
    expect(mocks.updateCalls).toEqual([
      { id: 'user-1', values: { email: 'guest@example.com', phone: '+79005550011' } },
    ]);
    expect(res.user.hasPassword).toBe(false);
  });

  it('email занят чужим id → 409 CONFLICT, details.field=email', async () => {
    mocks.userRow = userRow({ passwordHash: null });
    mocks.emailRow = userRow({ id: 'other-user' });

    const err = await expectAppError(makeService().updateProfile('user-1', { email: 'taken@example.com' }));
    expect(err.code).toBe(ErrorCode.CONFLICT);
    expect(err.httpStatus).toBe(409);
    expect(err.details).toEqual({ field: 'email' });
    expect(mocks.updateCalls).toHaveLength(0);
  });

  it('phone занят чужим id → 409 CONFLICT, details.field=phone', async () => {
    mocks.userRow = userRow({ passwordHash: null });
    mocks.phoneRow = userRow({ id: 'other-user', phone: '+79009999999' });

    const err = await expectAppError(makeService().updateProfile('user-1', { phone: '+79009999999' }));
    expect(err.code).toBe(ErrorCode.CONFLICT);
    expect(err.httpStatus).toBe(409);
    expect(err.details).toEqual({ field: 'phone' });
    expect(mocks.updateCalls).toHaveLength(0);
  });

  it('email/phone не изменились — без конфликта и без гейта пароля', async () => {
    mocks.userRow = userRow();
    mocks.updatedRow = userRow();

    await makeService().updateProfile('user-1', { email: 'ivan@example.com' });

    expect(mocks.verifyCalls).toHaveLength(0);
    expect(mocks.updateCalls).toEqual([{ id: 'user-1', values: {} }]);
  });

  it('попытка протолкнуть role/tenantId/passwordHash/isActive отбрасывается (белый список)', async () => {
    mocks.userRow = userRow();
    mocks.updatedRow = userRow();

    // zodPipe strip'ит unknown-поля до сервиса; каст имитирует «протолкнутое» тело —
    // сервис всё равно собирает payload только из именованных полей белого списка.
    await makeService().updateProfile('user-1', {
      name: 'Новое имя',
      role: 'SUPER_ADMIN',
      tenantId: 'evil-tenant',
      passwordHash: 'evil',
      isActive: false,
    } as never);

    expect(mocks.updateCalls).toEqual([{ id: 'user-1', values: { name: 'Новое имя' } }]);
  });

  it('аудит: profile.updated с before/after без хеша/пароля', async () => {
    mocks.userRow = userRow();
    mocks.updatedRow = userRow({ name: 'Новое имя' });

    await makeService().updateProfile('user-1', { name: 'Новое имя' });

    expect(mocks.auditEntries).toHaveLength(1);
    const entry = mocks.auditEntries[0]!;
    expect(entry.action).toBe('profile.updated');
    expect(entry.entityType).toBe('user');
    expect(entry.entityId).toBe('user-1');
    expect(entry.tenantId).toBe('tenant-1');
    expect(entry.before).toEqual({ name: 'Иван', email: 'ivan@example.com', phone: '+79001234567' });
    expect(entry.after).toEqual({ name: 'Новое имя', email: 'ivan@example.com', phone: '+79001234567' });
    expect(JSON.stringify(entry)).not.toContain('scrypt');
    expect(JSON.stringify(entry)).not.toContain('passwordHash');
  });

  it('пользователь не найден / неактивен → 401 UNAUTHORIZED', async () => {
    const err1 = await expectAppError(makeService().updateProfile('missing', { name: 'x' }));
    expect(err1.code).toBe(ErrorCode.UNAUTHORIZED);

    mocks.userRow = userRow({ isActive: false });
    const err2 = await expectAppError(makeService().updateProfile('user-1', { name: 'x' }));
    expect(err2.code).toBe(ErrorCode.UNAUTHORIZED);
  });
});