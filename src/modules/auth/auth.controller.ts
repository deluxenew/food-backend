import { Body, Controller, Get, Patch, Post, Req, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import multer from 'multer';
import type { Request } from 'express';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { Public } from '../../common/decorators/public.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import {
  customerRegisterSchema,
  customerSchema,
  loginSchema,
  passwordChangeSchema,
  passwordRequestSchema,
  passwordResetSchema,
  passwordSetSchema,
  profileUpdateSchema,
  refreshSchema,
  registerSchema,
  type CustomerDto,
  type CustomerRegisterDto,
  type LoginDto,
  type PasswordChangeDto,
  type PasswordRequestDto,
  type PasswordResetDto,
  type PasswordSetDto,
  type ProfileUpdateDto,
  type RefreshDto,
  type RegisterDto,
} from './dto/auth.dto';
import { AuthService } from './auth.service';
import { PasswordResetService } from './password-reset.service';

function tokenMeta(req: Request): { userAgent?: string; ip?: string } {
  return { userAgent: req.headers['user-agent'], ip: req.ip };
}

/**
 * Multipart-загрузка аватара: memoryStorage (pure JS), лимит 5 МБ.
 * MulterError LIMIT_FILE_SIZE маппится в 413 FILE_TOO_LARGE в GlobalExceptionFilter.
 */
const uploadAvatarInterceptor = FileInterceptor('file', {
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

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
   * Загрузка аватара (O1) — любая роль, включая CUSTOMER. Multipart-поле
   * "file", jpeg/png/webp ≤5 МБ + magic bytes (та же валидация, что у фото
   * меню — src/common/uploads/image-file). Хранение /uploads/avatars/<userId>.<ext>,
   * статика вне /api с CORP-заголовком (main.ts). Ответ: { user: UserResponse }
   * с обновлённым avatarUrl. Throttle как у PATCH /auth/me: мутация редкая.
   */
  @Post('avatar')
  @Throttle({ default: { limit: 10, ttl: 60 } })
  @UseInterceptors(uploadAvatarInterceptor)
  async uploadAvatar(@CurrentUser() user: { id: string }, @UploadedFile() file: Express.Multer.File | undefined) {
    return this.auth.updateAvatar(user.id, file);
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

  /**
   * O2: смена пароля парольного аккаунта — { currentPassword, newPassword }
   * (min 8). Неверный текущий/гость → 401/422. Чужие refresh-семьи гасятся,
   * текущая (familyId из access-JWT) сохраняется. Ответ: 201 { data: { user } }.
   */
  @Post('password-change')
  @Throttle({ default: { limit: 10, ttl: 60 } })
  async changePassword(
    @CurrentUser() user: { id: string; familyId?: string },
    @Body(zodPipe({ body: passwordChangeSchema })) dto: PasswordChangeDto,
  ) {
    return this.auth.changePassword(user.id, dto, user.familyId);
  }

  /**
   * O2: установка пароля passwordless-гостем — { newPassword } (min 8).
   * Только passwordHash == null; у парольного аккаунта → 422. Апгрейд меняет
   * hasPassword на true; чужие семьи гасятся, текущая сохраняется.
   */
  @Post('password-set')
  @Throttle({ default: { limit: 10, ttl: 60 } })
  async setPassword(
    @CurrentUser() user: { id: string; familyId?: string },
    @Body(zodPipe({ body: passwordSetSchema })) dto: PasswordSetDto,
  ) {
    return this.auth.setPassword(user.id, dto, user.familyId);
  }
}