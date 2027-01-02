import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { db } from '../../database/connection';
import { withTenantTx } from '../../database/with-tenant-tx';
import { tenants } from '../../database/schema/public/tenants';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { recordAudit } from '../../common/interceptors/audit.interceptor';
import { requestContext } from '../../common/context/request-context';
import { PasswordService } from './password.service';
import { TokensService, type AuthUser, type TokenMeta } from './tokens.service';
import { UsersRepository, type UserRow } from './users.repository';
import { AvatarUploadService } from './avatar-upload.service';
import type { MulterFile } from '../../common/uploads/image-file';
import { assertCustomerCardPhoneFree, syncCustomerCardInTx, upsertCustomerCard } from './customer-card';
import { DUMMY_PASSWORD_HASH } from '../../common/security/password';
import {
  clearLoginFailures,
  isLoginLocked,
  loginFailureIdentifier,
  registerLoginFailure,
} from './login-bruteforce';
import { TenantsService } from '../tenants/tenants.service';
import type {
  CustomerDto,
  CustomerRegisterDto,
  LoginDto,
  PasswordChangeDto,
  PasswordSetDto,
  ProfileUpdateDto,
  RegisterDto,
  TokenPairResponse,
  UserResponse,
} from './dto/auth.dto';

function normalizePhone(phone: string): string {
  return phone.replace(/[\s()-]/g, '');
}

@Injectable()
export class AuthService {
  constructor(
    private readonly users: UsersRepository,
    private readonly password: PasswordService,
    private readonly tokens: TokensService,
    private readonly tenants: TenantsService,
    private readonly avatars: AvatarUploadService,
  ) {}

  async login(dto: LoginDto, meta: TokenMeta): Promise<TokenPairResponse> {
    // S5: per-identifier защита от перебора — 5 неудач → lock 15 мин (429).
    const identifier = loginFailureIdentifier(dto);
    if (await isLoginLocked(identifier)) {
      throw new AppError(ErrorCode.RATE_LIMITED, 'Слишком много неудачных попыток входа — попробуйте позже');
    }
    const user = dto.email ? await this.users.findByEmail(dto.email) : await this.users.findByPhone(normalizePhone(dto.phone!));
    if (!user || !user.isActive || !user.passwordHash) {
      // S5: dummy-scrypt по неизвестному аккаунту — время ответа как у реального
      // пользователя (нет оракула существования по времени); неудача считается.
      await this.password.verify(dto.password, DUMMY_PASSWORD_HASH);
      await registerLoginFailure(identifier);
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Неверные учётные данные');
    }
    const ok = await this.password.verify(dto.password, user.passwordHash);
    if (!ok) {
      await registerLoginFailure(identifier);
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Неверные учётные данные');
    }
    // Экран входа для конкретной роли: проверка ПОСЛЕ пароля (не выдаёт роль
    // неавторизованному), до выдачи токенов и обновления lastLoginAt.
    if (dto.expectedRole && user.role !== dto.expectedRole) {
      throw new AppError(ErrorCode.FORBIDDEN, 'Учётная запись не подходит для этого экрана входа');
    }
    await clearLoginFailures(identifier);
    await this.users.touchLogin(user.id);
    const pair = await this.tokens.issuePair(toAuthUser(user), meta);
    return { ...pair, user: await this.toUserResponse(user) };
  }

  /** Саморегистрация владельца новой точки: tenant + owner + провижининг схемы. */
  async register(dto: RegisterDto, meta: TokenMeta): Promise<TokenPairResponse> {
    const { tenant, ownerUserId } = await this.tenants.registerOwner(dto);
    const user = await this.users.findById(ownerUserId);
    if (!user) {
      throw new AppError(ErrorCode.INTERNAL, 'Владелец не создан');
    }
    const pair = await this.tokens.issuePair(toAuthUser(user), meta);
    return { ...pair, user: await this.toUserResponse(user), tenantId: tenant.id };
  }

  async refresh(refreshToken: string, meta: TokenMeta): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> {
    return this.tokens.rotate(refreshToken, meta);
  }

  async logout(refreshToken: string): Promise<void> {
    await this.tokens.revokeFamily(refreshToken);
  }

  async me(userId: string): Promise<{ user: UserResponse; plan: string | null }> {
    const user = await this.users.findById(userId);
    if (!user || !user.isActive) {
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Пользователь не найден');
    }
    const plan = user.tenantId ? await this.users.getTenantPlan(user.tenantId) : null;
    return { user: await this.toUserResponse(user), plan };
  }

  /**
   * R1.2b: вход по одному знанию телефона ЗАКРЫТ (410 Gone). Захват чужого
   * аккаунта без кода недопустим (A1): гостевой вход — только после OTP
   * (POST /auth/otp-request → /auth/otp-verify, см. OtpService).
   */
  async customerEntry(_tenantSlug: string, _dto: CustomerDto, _meta: TokenMeta): Promise<TokenPairResponse> {
    throw new AppError(
      ErrorCode.GONE,
      'Вход по телефону без кода закрыт. Запросите код (POST /auth/otp-request) и подтвердите его (POST /auth/otp-verify).',
    );
  }

  /**
   * R1.2b: завершение OTP-входа ПОСЛЕ проверки кода (OtpService): найти/создать
   * CUSTOMER как раньше customerEntry, но только с валидным кодом.
   * Существующий гость — токены (A1 больше не 409: владение доказано кодом);
   * парольный аккаунт → 401 (вход с паролем); чужой тенант → 409.
   */
  async completeOtpCustomer(
    tenantSlug: string,
    identity: { phone: string | null; email: string | null; name: string },
    meta: TokenMeta,
  ): Promise<TokenPairResponse> {
    const [tenant] = await db
      .select({ id: tenants.id, status: tenants.status })
      .from(tenants)
      .where(eq(tenants.slug, tenantSlug))
      .limit(1);
    if (!tenant) {
      throw new AppError(ErrorCode.TENANT_NOT_FOUND, `Тенант "${tenantSlug}" не найден`);
    }
    if (tenant.status === 'SUSPENDED') {
      throw new AppError(ErrorCode.FORBIDDEN, 'Тенант приостановлен');
    }

    const existing = identity.phone
      ? await this.users.findByPhone(identity.phone)
      : identity.email
        ? await this.users.findByEmail(identity.email)
        : null;
    if (existing) {
      if (existing.tenantId !== tenant.id) {
        throw new AppError(ErrorCode.CONFLICT, 'Аккаунт зарегистрирован в другой точке');
      }
      if (!existing.isActive) {
        throw new AppError(ErrorCode.UNAUTHORIZED, 'Пользователь заблокирован');
      }
      if (existing.passwordHash != null) {
        throw new AppError(ErrorCode.UNAUTHORIZED, 'Аккаунт с паролем — используйте вход с паролем');
      }
      // Существующий гость: владение доказано кодом — карточка append-only (A2).
      if (existing.phone) {
        await upsertCustomerCard(tenant.id, { name: existing.name, phone: existing.phone, email: existing.email });
      }
      await this.users.touchLogin(existing.id);
      const pair = await this.tokens.issuePair(toAuthUser(existing), meta);
      return { ...pair, user: await this.toUserResponse(existing) };
    }

    const user = await this.users.create({
      phone: identity.phone,
      email: identity.email,
      passwordHash: null, // гостевой OTP-вход без пароля
      name: identity.name.trim() || 'Гость',
      role: 'CUSTOMER',
      tenantId: tenant.id,
    });
    if (identity.phone) {
      await upsertCustomerCard(tenant.id, { name: user.name, phone: identity.phone, email: identity.email });
    }
    await this.users.touchLogin(user.id);
    const pair = await this.tokens.issuePair(toAuthUser(user), meta);
    return { ...pair, user: await this.toUserResponse(user) };
  }

  /**
   * Регистрация клиента витрины паролем: email + телефон образуют связку
   * (дальнейший вход по любому из них + пароль), пароль хешируется.
   * Tenant резолвится по slug из query (?tenant=slug).
   */
  async customerRegister(tenantSlug: string, dto: CustomerRegisterDto, meta: TokenMeta): Promise<TokenPairResponse> {
    const phone = normalizePhone(dto.phone);
    const email = dto.email.trim();

    const [tenant] = await db
      .select({ id: tenants.id, status: tenants.status })
      .from(tenants)
      .where(eq(tenants.slug, tenantSlug))
      .limit(1);
    if (!tenant) {
      throw new AppError(ErrorCode.TENANT_NOT_FOUND, `Тенант "${tenantSlug}" не найден`);
    }
    if (tenant.status === 'SUSPENDED') {
      throw new AppError(ErrorCode.FORBIDDEN, 'Тенант приостановлен');
    }

    // Email и телефон уникальны платформы — занятость проверяем заранее.
    if (await this.users.findByEmail(email)) {
      throw new AppError(ErrorCode.CONFLICT, 'Email уже зарегистрирован');
    }
    if (await this.users.findByPhone(phone)) {
      throw new AppError(ErrorCode.CONFLICT, 'Телефон уже зарегистрирован');
    }

    const user = await this.users.create({
      email,
      phone,
      passwordHash: await this.password.hash(dto.password),
      name: dto.name,
      role: 'CUSTOMER',
      tenantId: tenant.id,
    });

    // Карточка клиента в тенантовой схеме (upsert по tenant+phone).
    await upsertCustomerCard(tenant.id, { name: dto.name, phone, email });

    await this.users.touchLogin(user.id);
    const pair = await this.tokens.issuePair(toAuthUser(user), meta);
    return { ...pair, user: await this.toUserResponse(user) };
  }

  /**
   * Обновление собственного профиля (B1, PATCH /auth/me — любая роль, включая
   * CUSTOMER). Правила:
   *  - белый список: принимаются ТОЛЬКО name/email/phone; role/tenantId/
   *    passwordHash/isActive не принимаются вовсе (payload собирается именованными полями);
   *  - email trim'ится, phone нормализуется тем же normalizePhone, что и при входе;
   *  - уникальность email/phone глобальна (public.users): занятость чужим id
   *    → 409 CONFLICT с details.field = 'email' | 'phone';
   *  - ГЕЙТ ПАРОЛЯ (security.md): у аккаунта С паролем смена email/phone требует
   *    currentPassword (verify через PasswordService); неверный/отсутствующий → 401.
   *    Passwordless-гость меняет поля без пароля; смена только name — без пароля у всех.
   *  - B2 (CUSTOMER + тенант): карточка customers синхронизируется В ТОЙ ЖЕ
   *    транзакции, что и обновление public.users (атомарность). Карточка ищется по (tenantId,
   *    СТАРЫЙ телефон): нет карточки (легаси) → создать с нулевыми счётчиками;
   *    есть → перенести на новый phone + перезаписать name/email (единственный
   *    легальный путь перезаписи полей карточки; заказный поток — append-only, A2).
   *    До мутаций: новый phone занят карточкой в тенанте → 409 {field:'phone'},
   *    ничего не меняется. Счётчики истории (ordersCount/totalSpentKopecks/
   *    lastOrderAt/addresses) не трогаются. Не-CUSTOMER — карточку не трогаем.
   * Аудит: событие profile.updated (audit_logs, before/after без хеша/пароля).
   */
  async updateProfile(userId: string, dto: ProfileUpdateDto): Promise<{ user: UserResponse }> {
    const user = await this.users.findById(userId);
    if (!user || !user.isActive) {
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Пользователь не найден');
    }

    const name = dto.name;
    const email = dto.email !== undefined ? dto.email.trim() : undefined;
    const phone = dto.phone !== undefined ? normalizePhone(dto.phone) : undefined;

    // «Меняется» = поле передано И значение отличается от текущего.
    const emailChanged = email !== undefined && email !== user.email;
    const phoneChanged = phone !== undefined && phone !== user.phone;

    // Гейт пароля: смена email/phone у аккаунта С паролем — только с currentPassword.
    if (user.passwordHash != null && (emailChanged || phoneChanged)) {
      if (!dto.currentPassword) {
        throw new AppError(ErrorCode.UNAUTHORIZED, 'Для смены email/phone требуется текущий пароль');
      }
      const ok = await this.password.verify(dto.currentPassword, user.passwordHash!);
      if (!ok) {
        throw new AppError(ErrorCode.UNAUTHORIZED, 'Неверный текущий пароль');
      }
    }

    // Уникальность email/phone по public.users (глобальная): чужой id → 409.
    if (emailChanged) {
      const taken = await this.users.findByEmail(email!);
      if (taken && taken.id !== userId) {
        throw new AppError(ErrorCode.CONFLICT, 'Email уже используется', { field: 'email' });
      }
    }
    if (phoneChanged) {
      const taken = await this.users.findByPhone(phone!);
      if (taken && taken.id !== userId) {
        throw new AppError(ErrorCode.CONFLICT, 'Телефон уже используется', { field: 'phone' });
      }
    }

    const payload = {
      ...(name !== undefined ? { name } : {}),
      ...(emailChanged ? { email } : {}),
      ...(phoneChanged ? { phone } : {}),
    };

    // B2: для CUSTOMER с тенантом — public.users и карточка customers в одной
    // транзакции (withTenantTx: search_path = схема тенанта + public). Карточка
    // ищется по СТАРОМУ телефону; счётчики истории не трогаются.
    const tenantId = user.role === 'CUSTOMER' ? user.tenantId : null;
    let updated: UserRow;
    if (tenantId && user.phone) {
      updated = await withTenantTx(tenantId, async (tx) => {
        // До мутаций: новый phone уже занят карточкой в тенанте → 409, Rollback.
        if (phoneChanged && phone) {
          await assertCustomerCardPhoneFree(tx, tenantId, phone);
        }
        const row = await this.users.updateProfile(userId, payload, tx);
        await syncCustomerCardInTx(tx, tenantId, {
          oldPhone: user.phone!,
          name: row.name,
          email: row.email,
          phone: row.phone ?? user.phone!,
        });
        return row;
      });
    } else {
      updated = await this.users.updateProfile(userId, payload);
    }

    await this.recordProfileAudit(user, updated);
    return { user: await this.toUserResponse(updated) };
  }

  /**
   * Загрузка аватара (O1, POST /auth/avatar — любая роль): файл валидируется
   * тем же assertImageFile, что и фото меню (jpeg/png/webp ≤5 МБ, magic bytes),
   * хранится /uploads/avatars/<userId>.<ext> (статика вне /api, CORP
   * cross-origin — см. main.ts). avatarUrl пишется в public.users; повторная
   * загрузка перезаписывает слот, файл старого расширения удаляется.
   * Аудит: событие avatar.updated (before/after — только avatarUrl).
   */
  async updateAvatar(userId: string, file: MulterFile | undefined): Promise<{ user: UserResponse }> {
    const user = await this.users.findById(userId);
    if (!user || !user.isActive) {
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Пользователь не найден');
    }
    const avatarUrl = await this.avatars.saveAvatar(userId, file, user.avatarUrl);
    const updated = await this.users.setAvatar(userId, avatarUrl);
    await this.recordAvatarAudit(user, updated);
    return { user: await this.toUserResponse(updated) };
  }

  /**
   * O2: смена пароля (POST /auth/password-change) — только аккаунт С паролем.
   * Текущий пароль сверяется scrypt-verify (константное время); новый хешируется
   * тем же scrypt (min 8 — на уровне zod-схемы). После успеха чужие refresh-семьи
   * гасятся (TokensService.revokeOtherFamilies), текущая (familyId из JWT) жива.
   * Аудит password.changed — без хешей/паролей.
   */
  async changePassword(
    userId: string,
    dto: PasswordChangeDto,
    familyId?: string,
  ): Promise<{ user: UserResponse; accessToken: string }> {
    const user = await this.users.findById(userId);
    if (!user || !user.isActive) {
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Пользователь не найден');
    }
    if (!user.passwordHash) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'У аккаунта нет пароля — установите его через /auth/password-set');
    }
    const ok = await this.password.verify(dto.currentPassword, user.passwordHash);
    if (!ok) {
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Неверный текущий пароль');
    }
    const hash = await this.password.hash(dto.newPassword);
    await this.users.setPassword(userId, hash);
    // F2: прежние ссылки сброса больше не действуют после ручной смены.
    await this.users.clearPasswordResetTokens(userId);
    await this.tokens.revokeOtherFamilies(userId, familyId);
    await this.recordPasswordAudit(user, 'password.changed');
    const updated = { ...user, passwordHash: hash };
    // Хеш наружу не отдаётся — only hasPassword в UserResponse. F3: accessToken
    // переподписывается с новым хешем (emailVerified актуален без refresh).
    return {
      user: await this.toUserResponse(updated),
      accessToken: this.tokens.signAccess(toAuthUser(updated), familyId),
    };
  }

  /**
   * O2: установка пароля (POST /auth/password-set) — только passwordless-гость
   * (passwordHash == null). Апгрейд до парольного аккаунта: hasPassword → true.
   * Парольный аккаунт сюда не пускаем (422 — используй password-change).
   * Чужие refresh-семьи гасятся так же, как при смене; текущая сохраняется.
   * Аудит password.set — без хешей/паролей.
   */
  async setPassword(
    userId: string,
    dto: PasswordSetDto,
    familyId?: string,
  ): Promise<{ user: UserResponse; accessToken: string }> {
    const user = await this.users.findById(userId);
    if (!user || !user.isActive) {
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Пользователь не найден');
    }
    if (user.passwordHash != null) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'У аккаунта уже есть пароль — используйте /auth/password-change');
    }
    const hash = await this.password.hash(dto.newPassword);
    await this.users.setPassword(userId, hash);
    // F2: прежние ссылки сброса больше не действуют после установки пароля.
    await this.users.clearPasswordResetTokens(userId);
    await this.tokens.revokeOtherFamilies(userId, familyId);
    await this.recordPasswordAudit(user, 'password.set');
    const updated = { ...user, passwordHash: hash };
    // F3: новый accessToken с emailVerified=true (хеш теперь задан).
    return {
      user: await this.toUserResponse(updated),
      accessToken: this.tokens.signAccess(toAuthUser(updated), familyId),
    };
  }

  /** UserResponse с slug точки: фронтенд использует его для X-Tenant-Slug. */
  private async toUserResponse(user: UserRow): Promise<UserResponse> {
    const tenantSlug = user.tenantId ? await this.users.getTenantSlug(user.tenantId) : null;
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: user.role,
      tenantId: user.tenantId,
      tenantSlug,
      hasPassword: user.passwordHash != null,
      avatarUrl: user.avatarUrl,
    };
  }

  /**
   * Аудит profile.updated в public.audit_logs (существующая таблица журнала —
   * см. AuditInterceptor / platform/audit). Before/after — только изменяемые
   * поля профиля; хеш/пароль в журнал НЕ попадают. Ошибка аудита не роняет
   * ответ (образец AuditInterceptor).
   */
  private async recordProfileAudit(before: UserRow, after: UserRow): Promise<void> {
    try {
      await recordAudit({
        tenantId: after.tenantId,
        userId: after.id,
        action: 'profile.updated',
        entityType: 'user',
        entityId: after.id,
        before: { name: before.name, email: before.email, phone: before.phone },
        after: { name: after.name, email: after.email, phone: after.phone },
        requestId: requestContext.requestId() ?? null,
      });
    } catch {
      // Аудит не должен ронять ответ.
    }
  }

  /** Аудит avatar.updated: before/after — только avatarUrl (без прочих полей). */
  private async recordAvatarAudit(before: UserRow, after: UserRow): Promise<void> {
    try {
      await recordAudit({
        tenantId: after.tenantId,
        userId: after.id,
        action: 'avatar.updated',
        entityType: 'user',
        entityId: after.id,
        before: { avatarUrl: before.avatarUrl },
        after: { avatarUrl: after.avatarUrl },
        requestId: requestContext.requestId() ?? null,
      });
    } catch {
      // Аудит не должен ронять ответ.
    }
  }

  /**
   * Аудит O2: password.changed / password.set — before/after содержат только
   * hasPassword. Хеш пароля в журнал НЕ попадает (ни в логах, ни в ответе).
   */
  private async recordPasswordAudit(before: UserRow, action: 'password.changed' | 'password.set'): Promise<void> {
    try {
      await recordAudit({
        tenantId: before.tenantId,
        userId: before.id,
        action,
        entityType: 'user',
        entityId: before.id,
        before: { hasPassword: before.passwordHash != null },
        after: { hasPassword: true },
        requestId: requestContext.requestId() ?? null,
      });
    } catch {
      // Аудит не должен ронять ответ.
    }
  }
}

function toAuthUser(user: UserRow): AuthUser {
  return {
    id: user.id,
    role: user.role,
    tenantId: user.tenantId,
    email: user.email,
    name: user.name,
    passwordHash: user.passwordHash,
  };
}