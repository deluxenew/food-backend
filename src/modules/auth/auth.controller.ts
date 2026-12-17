import { Body, Controller, Get, Patch, Post, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { Public } from '../../common/decorators/public.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import {
  customerRegisterSchema,
  customerSchema,
  loginSchema,
  passwordRequestSchema,
  passwordResetSchema,
  profileUpdateSchema,
  refreshSchema,
  registerSchema,
  type CustomerDto,
  type CustomerRegisterDto,
  type LoginDto,
  type PasswordRequestDto,
  type PasswordResetDto,
  type ProfileUpdateDto,
  type RefreshDto,
  type RegisterDto,
} from './dto/auth.dto';
import { AuthService } from './auth.service';
import { PasswordResetService } from './password-reset.service';

function tokenMeta(req: Request): { userAgent?: string; ip?: string } {
  return { userAgent: req.headers['user-agent'], ip: req.ip };
}

/** Tenant-слаг витрины из query (?tenant=slug); /auth не проходит tenant-middleware. */
function requireTenantSlug(req: Request): string {
  const slug = (req.query as Record<string, unknown>).tenant;
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/.test(slug)) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'Нужен query-параметр tenant (slug точки)');
  }
  return slug;
}

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly passwordResetService: PasswordResetService,
  ) {}

  @Public()
  @Post('login')
  async login(@Body(zodPipe({ body: loginSchema })) dto: LoginDto, @Req() req: Request) {
    return this.auth.login(dto, tokenMeta(req));
  }

  @Public()
  @Post('register')
  async register(@Body(zodPipe({ body: registerSchema })) dto: RegisterDto, @Req() req: Request) {
    return this.auth.register(dto, tokenMeta(req));
  }

  @Public()
  @Post('refresh')
  async refresh(@Body(zodPipe({ body: refreshSchema })) dto: RefreshDto, @Req() req: Request) {
    return this.auth.refresh(dto.refreshToken, tokenMeta(req));
  }

  @Public()
  @Post('logout')
  async logout(@Body(zodPipe({ body: refreshSchema })) dto: RefreshDto): Promise<void> {
    await this.auth.logout(dto.refreshToken);
  }

  @Get('me')
  async me(@CurrentUser() user: { id: string }) {
    return this.auth.me(user.id);
  }

  /**
   * Обновление собственного профиля (B1) — любая роль, включая CUSTOMER.
   * Белый список: name/email/phone (+ currentPassword как гейт при смене
   * email/phone у аккаунта С паролем — правила в AuthService.updateProfile).
   * Ответ: { user: UserResponse } (envelope → { data: { user } }), PATCH → 200.
   * Throttler строже глобального лимита: мутация профиля — редкое действие;
   * перебор currentPassword здесь упирается в 401, лимит страхует от флуда.
   */
  @Patch('me')
  @Throttle({ default: { limit: 10, ttl: 60 } })
  async updateMe(@CurrentUser() user: { id: string }, @Body(zodPipe({ body: profileUpdateSchema })) dto: ProfileUpdateDto) {
    return this.auth.updateProfile(user.id, dto);
  }

  /**
   * Гостевой вход клиента: slug точки в query (?tenant=slug, dev-friendly),
   * телефон + имя в теле. Tenant не резолвится middleware — сервис сам проверяет.
   */
  @Public()
  @Post('customer-entry')
  async customerEntry(
    @Body(zodPipe({ body: customerSchema })) dto: CustomerDto,
    @Req() req: Request,
  ) {
    return this.auth.customerEntry(requireTenantSlug(req), dto, tokenMeta(req));
  }

  /** Регистрация клиента витрины паролем (email + телефон + пароль). */
  @Public()
  @Post('customer-register')
  async customerRegister(
    @Body(zodPipe({ body: customerRegisterSchema })) dto: CustomerRegisterDto,
    @Req() req: Request,
  ) {
    return this.auth.customerRegister(requireTenantSlug(req), dto, tokenMeta(req));
  }

  /** Запрос ссылки сброса пароля (email или телефон) — письмо на почту аккаунта. */
  @Public()
  @Post('password-request')
  async passwordRequest(@Body(zodPipe({ body: passwordRequestSchema })) dto: PasswordRequestDto) {
    return this.passwordResetService.requestReset(dto.identifier);
  }

  /** Сброс пароля по токену из письма. */
  @Public()
  @Post('password-reset')
  async passwordReset(@Body(zodPipe({ body: passwordResetSchema })) dto: PasswordResetDto) {
    return this.passwordResetService.resetPassword(dto.token, dto.password);
  }
}