import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { db } from '../../database/connection';
import { withTenantTx } from '../../database/with-tenant-tx';
import { customers } from '../../database/schema/tenant/customers';
import { tenants } from '../../database/schema/public/tenants';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { PasswordService } from './password.service';
import { TokensService, type AuthUser, type TokenMeta } from './tokens.service';
import { UsersRepository, type UserRow } from './users.repository';
import { TenantsService } from '../tenants/tenants.service';
import type { CustomerDto, CustomerRegisterDto, LoginDto, RegisterDto, TokenPairResponse, UserResponse } from './dto/auth.dto';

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
  ) {}

  async login(dto: LoginDto, meta: TokenMeta): Promise<TokenPairResponse> {
    const user = dto.email ? await this.users.findByEmail(dto.email) : await this.users.findByPhone(normalizePhone(dto.phone!));
    if (!user || !user.isActive || !user.passwordHash) {
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Неверные учётные данные');
    }
    const ok = await this.password.verify(dto.password, user.passwordHash);
    if (!ok) {
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Неверные учётные данные');
    }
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

  async refresh(refreshToken: string, meta: TokenMeta): Promise<{ accessToken: string; refreshToken: string }> {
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
   * Гостевой вход клиента (телефон + имя, без пароля).
   * Tenant резолвится по slug из тела (путь /auth не проходит tenant-middleware).
   */
  async customerEntry(tenantSlug: string, dto: CustomerDto, meta: TokenMeta): Promise<TokenPairResponse> {
    const phone = normalizePhone(dto.phone);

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

    let user = await this.users.findByPhone(phone);
    if (user) {
      if (user.tenantId !== tenant.id) {
        throw new AppError(ErrorCode.CONFLICT, 'Телефон зарегистрирован в другой точке');
      }
      if (!user.isActive) {
        throw new AppError(ErrorCode.UNAUTHORIZED, 'Пользователь заблокирован');
      }
    } else {
      user = await this.users.create({
        phone,
        email: dto.email ?? null,
        passwordHash: null, // гостевой вход — TODO: OTP через SMS-адаптер
        name: dto.name,
        role: 'CUSTOMER',
        tenantId: tenant.id,
      });
    }

    // Карточка клиента в тенантовой схеме (upsert по tenant+phone).
    await withTenantTx(tenant.id, async (tx) => {
      await tx
        .insert(customers)
        .values({ tenantId: tenant.id, name: dto.name, phone, email: dto.email ?? null })
        .onConflictDoUpdate({
          target: [customers.tenantId, customers.phone],
          set: { name: dto.name, email: dto.email ?? null, updatedAt: new Date() },
        });
    });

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
    await withTenantTx(tenant.id, async (tx) => {
      await tx
        .insert(customers)
        .values({ tenantId: tenant.id, name: dto.name, phone, email })
        .onConflictDoUpdate({
          target: [customers.tenantId, customers.phone],
          set: { name: dto.name, email, updatedAt: new Date() },
        });
    });

    await this.users.touchLogin(user.id);
    const pair = await this.tokens.issuePair(toAuthUser(user), meta);
    return { ...pair, user: await this.toUserResponse(user) };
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
    };
  }
}

function toAuthUser(user: UserRow): AuthUser {
  return { id: user.id, role: user.role, tenantId: user.tenantId, email: user.email, name: user.name };
}