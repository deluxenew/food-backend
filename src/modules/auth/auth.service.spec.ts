/**
 * Юнит: AuthService.updateProfile (B1, PATCH /auth/me) + profileUpdateSchema.
 * Покрывает: белый список полей (role/tenantId/passwordHash/isActive не
 * принимаются), гейт currentPassword при смене email/phone у аккаунта С паролем
 * (отсутствующий/неверный → 401), passwordless-гость без пароля, name-only без
 * пароля, глобальная уникальность email/phone (чужой id → 409 с details.field),
 * нормализация phone/trim email, аудит profile.updated (без хеша), hasPassword
 * в UserResponse, пустой dto → 422 на уровне схемы.
 * B2: синхронизация карточки customers — name-only/смена phone вызывают
 * syncCustomerCardInTx в той же транзакции (старый phone — ключ поиска),
 * конфликт карточки → 409 без мутаций (атомарность), STAFF карточку не трогает.
 * O1: updateAvatar (POST /auth/avatar) — avatarUrl в ответе, previousUrl
 * передаётся saveAvatar, аудит avatar.updated (before/after — только URL).
 * O2: changePassword/setPassword — scrypt, смена/установка только для
 * соответствующих аккаунтов, гашение чужих refresh-семей (текущая остаётся),
 * аудит password.changed/password.set (только hasPassword, без хешей).
 * Все внешние зависимости замоканы — инфраструктура не нужна.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';
import { profileUpdateSchema, passwordChangeSchema, passwordSetSchema } from './dto/auth.dto';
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
  /** B2: вызовы withTenantTx (id тенанта). */
  txCalls: [] as string[],
  /** B2: карточка с новым phone занята → assertCustomerCardPhoneFree бросает 409. */
  cardConflict: false,
  /** B2: вызовы syncCustomerCardInTx (payload без tx). */
  syncCalls: [] as Array<{ tenantId: string; data: Record<string, unknown> }>,
  /** O1: вызовы AvatarUploadService.saveAvatar. */
  avatarSaveCalls: [] as Array<{ userId: string; previousUrl: string | null | undefined }>,
  /** O1: результат saveAvatar (URL аватара). */
  avatarUrlResult: null as string | null,
  /** O1: вызовы UsersRepository.setAvatar. */
  setAvatarCalls: [] as Array<{ id: string; avatarUrl: string }>,
  /** O2: вызовы UsersRepository.setPassword. */
  setPasswordCalls: [] as Array<{ id: string; passwordHash: string }>,
  /** O2: вызовы TokensService.revokeOtherFamilies. */
  revokeCalls: [] as Array<{ userId: string; familyId?: string }>,
  /** F2: вызовы UsersRepository.clearPasswordResetTokens. */
  clearResetCalls: [] as string[],
  /** F3: вызовы TokensService.signAccess ({userId, passwordHash, familyId}). */
  signCalls: [] as Array<{ userId: string; passwordHash: string | null; familyId?: string }>,
}));

vi.mock('../../database/connection', () => ({ db: {}, pool: { end: async () => {} } }));
vi.mock('../../database/with-tenant-tx', () => ({
  withTenantTx: (tenantId: string, fn: (tx: unknown) => Promise<unknown>) => {
    mocks.txCalls.push(tenantId);
    return fn({ tx: 'fake' });
  },
}));
vi.mock('./customer-card', async () => {
  const { AppError, ErrorCode } = await import('../../common/errors/app-error');
  return {
    upsertCustomerCard: async () => {},
    assertCustomerCardPhoneFree: async (_tx: unknown, _tenantId: string, _phone: string) => {
      if (mocks.cardConflict) {
        throw new AppError(ErrorCode.CONFLICT, 'Телефон уже используется другой карточкой клиента', {
          field: 'phone',
        });
      }
    },
    syncCustomerCardInTx: async (_tx: unknown, tenantId: string, data: Record<string, unknown>) => {
      mocks.syncCalls.push({ tenantId, data });
    },
  };
});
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
// S5: логин-счётчик не тестируется здесь (свой spec) — без обращения к Redis.
vi.mock('./login-bruteforce', () => ({
  loginFailureIdentifier: (dto: { email?: string; phone?: string }) =>
    dto.email ? `email:${dto.email.toLowerCase()}` : `phone:${dto.phone ?? ''}`,
  isLoginLocked: async () => false,
  registerLoginFailure: async () => ({ failures: 1, locked: false }),
  clearLoginFailures: async () => {},
}));

/** Строка public.users (UserRow) с переопределениями. */
function userRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'user-1',
    email: 'ivan@example.com',
    phone: '+79001234567',
    passwordHash: 'scrypt$32768$8$1$salt$hash',
    avatarUrl: null,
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
    setAvatar: async (id: string, avatarUrl: string) => {
      mocks.setAvatarCalls.push({ id, avatarUrl });
      return userRow({ avatarUrl });
    },
    setPassword: async (id: string, passwordHash: string) => {
      mocks.setPasswordCalls.push({ id, passwordHash });
    },
    clearPasswordResetTokens: async (id: string) => {
      mocks.clearResetCalls.push(id);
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
  const avatars = {
    saveAvatar: async (userId: string, _file: unknown, previousUrl: string | null | undefined) => {
      mocks.avatarSaveCalls.push({ userId, previousUrl });
      return mocks.avatarUrlResult ?? `/uploads/avatars/${userId}.png`;
    },
  };
  const tokens = {
    revokeOtherFamilies: async (userId: string, familyId?: string) => {
      mocks.revokeCalls.push({ userId, familyId });
    },
    signAccess: (user: { id: string; passwordHash: string | null }, familyId?: string) => {
      mocks.signCalls.push({ userId: user.id, passwordHash: user.passwordHash, familyId });
      return `signed:${user.id}:${familyId ?? 'none'}`;
    },
  };
  return new AuthService(users as never, password as never, tokens as never, {} as never, avatars as never);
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
  mocks.txCalls = [];
  mocks.cardConflict = false;
  mocks.syncCalls = [];
  mocks.avatarSaveCalls = [];
  mocks.avatarUrlResult = null;
  mocks.setAvatarCalls = [];
  mocks.setPasswordCalls = [];
  mocks.revokeCalls = [];
  mocks.clearResetCalls = [];
  mocks.signCalls = [];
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

describe('AuthService.updateProfile — синхронизация карточки (B2)', () => {
  it('CUSTOMER: name-only обновляет карточку в той же транзакции (старый phone → ключ)', async () => {
    mocks.userRow = userRow();
    mocks.updatedRow = userRow({ name: 'Новое имя' });

    await makeService().updateProfile('user-1', { name: 'Новое имя' });

    expect(mocks.txCalls).toEqual(['tenant-1']);
    expect(mocks.syncCalls).toEqual([
      {
        tenantId: 'tenant-1',
        data: { oldPhone: '+79001234567', name: 'Новое имя', email: 'ivan@example.com', phone: '+79001234567' },
      },
    ]);
    // public.users обновлён той же транзакцией (executor передан репозиторию).
    expect(mocks.updateCalls).toHaveLength(1);
  });

  it('CUSTOMER: смена phone переносит карточку (oldPhone → новый), email из профиля', async () => {
    const guest = userRow({ passwordHash: null, phone: '+79001234567' });
    mocks.userRow = guest;
    mocks.updatedRow = userRow({ passwordHash: null, phone: '+79005550011' });

    await makeService().updateProfile('user-1', { phone: '+79005550011' });

    expect(mocks.syncCalls).toEqual([
      {
        tenantId: 'tenant-1',
        data: { oldPhone: '+79001234567', name: 'Иван', email: 'ivan@example.com', phone: '+79005550011' },
      },
    ]);
  });

  it('CUSTOMER: карточка с новым phone занята → 409 {field:phone}; public.users НЕ обновлён (атомарность)', async () => {
    mocks.userRow = userRow({ passwordHash: null });
    mocks.cardConflict = true;

    const err = await expectAppError(makeService().updateProfile('user-1', { phone: '+79009999999' }));
    expect(err.code).toBe(ErrorCode.CONFLICT);
    expect(err.httpStatus).toBe(409);
    expect(err.details).toEqual({ field: 'phone' });
    // До мутаций: ни users, ни карточка не тронуты (транзакция откатывается).
    expect(mocks.updateCalls).toHaveLength(0);
    expect(mocks.syncCalls).toHaveLength(0);
  });

  it('STAFF — карточку не трогаем: без withTenantTx и без sync', async () => {
    mocks.userRow = userRow({ role: 'STAFF', passwordHash: null });
    mocks.updatedRow = userRow({ role: 'STAFF', name: 'Новое имя' });

    await makeService().updateProfile('user-1', { name: 'Новое имя' });

    expect(mocks.txCalls).toHaveLength(0);
    expect(mocks.syncCalls).toHaveLength(0);
    expect(mocks.updateCalls).toEqual([{ id: 'user-1', values: { name: 'Новое имя' } }]);
  });
});

describe('AuthService.updateAvatar (O1, POST /auth/avatar)', () => {
  const fakeFile = { buffer: Buffer.from('pixels'), mimetype: 'image/png', size: 6 };

  it('успех: saveAvatar(предыдущий URL) → setAvatar → user.avatarUrl в ответе', async () => {
    mocks.userRow = userRow();
    mocks.avatarUrlResult = '/uploads/avatars/user-1.png';

    const res = await makeService().updateAvatar('user-1', fakeFile as never);

    expect(mocks.avatarSaveCalls).toEqual([{ userId: 'user-1', previousUrl: null }]);
    expect(mocks.setAvatarCalls).toEqual([{ id: 'user-1', avatarUrl: '/uploads/avatars/user-1.png' }]);
    expect(res.user.avatarUrl).toBe('/uploads/avatars/user-1.png');
  });

  it('предыдущий avatarUrl передаётся saveAvatar (смена расширения — удаление старого)', async () => {
    mocks.userRow = userRow({ avatarUrl: '/uploads/avatars/user-1.jpg' });
    mocks.avatarUrlResult = '/uploads/avatars/user-1.webp';

    const res = await makeService().updateAvatar('user-1', fakeFile as never);

    expect(mocks.avatarSaveCalls).toEqual([{ userId: 'user-1', previousUrl: '/uploads/avatars/user-1.jpg' }]);
    expect(res.user.avatarUrl).toBe('/uploads/avatars/user-1.webp');
  });

  it('аудит: avatar.updated с before/after — только avatarUrl', async () => {
    mocks.userRow = userRow();
    mocks.avatarUrlResult = '/uploads/avatars/user-1.png';

    await makeService().updateAvatar('user-1', fakeFile as never);

    expect(mocks.auditEntries).toHaveLength(1);
    const entry = mocks.auditEntries[0]!;
    expect(entry.action).toBe('avatar.updated');
    expect(entry.entityType).toBe('user');
    expect(entry.entityId).toBe('user-1');
    expect(entry.before).toEqual({ avatarUrl: null });
    expect(entry.after).toEqual({ avatarUrl: '/uploads/avatars/user-1.png' });
  });

  it('пользователь не найден / неактивен → 401; файл НЕ сохраняется', async () => {
    const err1 = await expectAppError(makeService().updateAvatar('missing', fakeFile as never));
    expect(err1.code).toBe(ErrorCode.UNAUTHORIZED);

    mocks.userRow = userRow({ isActive: false });
    const err2 = await expectAppError(makeService().updateAvatar('user-1', fakeFile as never));
    expect(err2.code).toBe(ErrorCode.UNAUTHORIZED);

    expect(mocks.avatarSaveCalls).toHaveLength(0);
    expect(mocks.setAvatarCalls).toHaveLength(0);
  });
});

describe('схемы пароля (O2)', () => {
  it('passwordChangeSchema: currentPassword обязателен, новый — min 8', () => {
    expect(passwordChangeSchema.safeParse({ currentPassword: 'old', newPassword: 'short' }).success).toBe(false);
    expect(passwordChangeSchema.safeParse({ newPassword: 'NewSecret123!' }).success).toBe(false);
    const ok = passwordChangeSchema.safeParse({ currentPassword: 'old', newPassword: 'NewSecret123!', role: 'ADMIN' });
    expect(ok.success).toBe(true);
    expect(ok.success && ok.data).toEqual({ currentPassword: 'old', newPassword: 'NewSecret123!' });
  });

  it('passwordSetSchema: min 8, unknown-поля strip-ятся', () => {
    expect(passwordSetSchema.safeParse({ newPassword: 'short' }).success).toBe(false);
    const ok = passwordSetSchema.safeParse({ newPassword: 'NewSecret123!', passwordHash: 'hack' });
    expect(ok.success).toBe(true);
    expect(ok.success && ok.data).toEqual({ newPassword: 'NewSecret123!' });
  });
});

describe('AuthService.changePassword / setPassword (O2)', () => {
  const change = { currentPassword: 'OldSecret123!', newPassword: 'NewSecret123!' };
  const set = { newPassword: 'NewSecret123!' };

  it('смена: verify текущего → scrypt-hash нового → setPassword → гашение чужих семей', async () => {
    mocks.userRow = userRow();

    const res = await makeService().changePassword('user-1', change, 'family-A');

    expect(mocks.verifyCalls).toEqual([{ password: 'OldSecret123!', hash: 'scrypt$32768$8$1$salt$hash' }]);
    expect(mocks.setPasswordCalls).toEqual([{ id: 'user-1', passwordHash: 'hashed:NewSecret123!' }]);
    expect(mocks.clearResetCalls).toEqual(['user-1']); // F2: старые ссылки сброса мертвы
    expect(mocks.revokeCalls).toEqual([{ userId: 'user-1', familyId: 'family-A' }]);
    // F3: accessToken переподписан с новым хешем и той же семьёй.
    expect(mocks.signCalls).toEqual([{ userId: 'user-1', passwordHash: 'hashed:NewSecret123!', familyId: 'family-A' }]);
    expect(res.accessToken).toBe('signed:user-1:family-A');
    expect(res.user.hasPassword).toBe(true);
    expect(res.user.email).toBe('ivan@example.com');
    // Ни хеш, ни пароль в ответ не попадают.
    expect(JSON.stringify(res.user)).not.toContain('scrypt');
    expect(JSON.stringify(res.user)).not.toContain('NewSecret123!');
  });

  it('смена: неверный currentPassword → 401; nothing мутирует', async () => {
    mocks.userRow = userRow();
    mocks.verifyResult = false;

    const err = await expectAppError(makeService().changePassword('user-1', change, 'family-A'));
    expect(err.code).toBe(ErrorCode.UNAUTHORIZED);
    expect(mocks.setPasswordCalls).toHaveLength(0);
    expect(mocks.revokeCalls).toHaveLength(0);
    expect(mocks.clearResetCalls).toHaveLength(0);
    expect(mocks.auditEntries).toHaveLength(0);
  });

  it('смена: гость без пароля → 422; гейт не вызывается', async () => {
    mocks.userRow = userRow({ passwordHash: null });

    const err = await expectAppError(makeService().changePassword('user-1', change, 'family-A'));
    expect(err.code).toBe(ErrorCode.VALIDATION_ERROR);
    expect(mocks.verifyCalls).toHaveLength(0);
    expect(mocks.setPasswordCalls).toHaveLength(0);
    expect(mocks.revokeCalls).toHaveLength(0);
    expect(mocks.clearResetCalls).toHaveLength(0);
  });

  it('смена/установка: нет пользователя или неактивен → 401', async () => {
    const err1 = await expectAppError(makeService().changePassword('missing', change));
    expect(err1.code).toBe(ErrorCode.UNAUTHORIZED);

    mocks.userRow = userRow({ isActive: false });
    const err2 = await expectAppError(makeService().setPassword('user-1', set));
    expect(err2.code).toBe(ErrorCode.UNAUTHORIZED);
    expect(mocks.setPasswordCalls).toHaveLength(0);
  });

  it('смена: старый access-токен без familyId → ревок получает undefined (фолбэк)', async () => {
    mocks.userRow = userRow();
    await makeService().changePassword('user-1', change);
    expect(mocks.revokeCalls).toEqual([{ userId: 'user-1', familyId: undefined }]);
  });

  it('установка: гость → scrypt-hash, hasPassword=true в ответе, чужие семьи гасятся', async () => {
    mocks.userRow = userRow({ passwordHash: null });

    const res = await makeService().setPassword('user-1', set, 'family-B');

    expect(mocks.verifyCalls).toHaveLength(0);
    expect(mocks.setPasswordCalls).toEqual([{ id: 'user-1', passwordHash: 'hashed:NewSecret123!' }]);
    expect(mocks.clearResetCalls).toEqual(['user-1']); // F2
    expect(mocks.revokeCalls).toEqual([{ userId: 'user-1', familyId: 'family-B' }]);
    // F3: гость получил accessToken с emailVerified (хеш задан).
    expect(mocks.signCalls).toEqual([{ userId: 'user-1', passwordHash: 'hashed:NewSecret123!', familyId: 'family-B' }]);
    expect(res.accessToken).toBe('signed:user-1:family-B');
    expect(res.user.hasPassword).toBe(true);
    expect(JSON.stringify(res.user)).not.toContain('scrypt');
  });

  it('установка: парольный аккаунт → 422, мутаций нет', async () => {
    mocks.userRow = userRow();
    const err = await expectAppError(makeService().setPassword('user-1', set, 'family-B'));
    expect(err.code).toBe(ErrorCode.VALIDATION_ERROR);
    expect(mocks.setPasswordCalls).toHaveLength(0);
    expect(mocks.revokeCalls).toHaveLength(0);
    expect(mocks.clearResetCalls).toHaveLength(0);
    expect(mocks.auditEntries).toHaveLength(0);
  });

  it('аудит: password.changed / password.set — только hasPassword, без хеша', async () => {
    mocks.userRow = userRow();
    await makeService().changePassword('user-1', change, 'family-A');
    mocks.userRow = userRow({ passwordHash: null });
    await makeService().setPassword('user-1', set, 'family-B');

    expect(mocks.auditEntries).toHaveLength(2);
    expect(mocks.auditEntries[0]).toMatchObject({
      action: 'password.changed',
      entityType: 'user',
      entityId: 'user-1',
      before: { hasPassword: true },
      after: { hasPassword: true },
      requestId: 'req-1',
    });
    expect(mocks.auditEntries[1]).toMatchObject({
      action: 'password.set',
      before: { hasPassword: false },
      after: { hasPassword: true },
    });
    expect(JSON.stringify(mocks.auditEntries)).not.toContain('scrypt');
    expect(JSON.stringify(mocks.auditEntries)).not.toContain('NewSecret123!');
  });
});