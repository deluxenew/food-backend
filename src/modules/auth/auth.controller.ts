import { Body, Controller, Get, Patch, Post, Req, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBody } from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { zodJsonSchema } from '../../common/swagger/openapi';
import multer from 'multer';
import type { Request, Response } from 'express';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { Public } from '../../common/decorators/public.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { CookieCsrfGuard } from '../../common/guards/cookie-csrf.guard';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import {
  clearRefreshCookie,
  readRefreshCookie,
  setRefreshCookie,
} from '../../common/http/refresh-cookie';
import {
  customerRegisterSchema,
  customerSchema,
  loginSchema,
  otpRequestSchema,
  otpVerifySchema,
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
  type OtpRequestDto,
  type OtpVerifyDto,
  type PasswordChangeDto,
  type PasswordRequestDto,
  type PasswordResetDto,
  type PasswordSetDto,
  type ProfileUpdateDto,
  type RefreshDto,
  type RegisterDto,
  type TokenPairResponse,
} from './dto/auth.dto';
import { AuthService } from './auth.service';
import { OtpService } from './otp.service';
import { PasswordResetService } from './password-reset.service';

function tokenMeta(req: Request): { userAgent?: string; ip?: string } {
  return { userAgent: req.headers['user-agent'], ip: req.ip };
}

/**
 * S3: выдача пары токенов — refresh уходит в httpOnly-cookie, из JSON-тела
 * исключается (иначе XSS читает долгоживущий токен из ответа).
 * Возвращает тело без refreshToken для конверта {data}.
 */
function deliverPair(res: Response, pair: TokenPairResponse): Omit<TokenPairResponse, 'refreshToken'> {
  setRefreshCookie(res, pair.refreshToken);
  const { refreshToken: _refreshToken, ...body } = pair;
  return body;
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

/** Tenant из ?tenant=, если задан и валиден; иначе undefined (сервис решит). */
function optionalTenantSlug(req: Request): string | undefined {
  const slug = (req.query as Record<string, unknown>).tenant;
  return typeof slug === 'string' && /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/.test(slug) ? slug : undefined;
}

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly otp: OtpService,
    private readonly passwordResetService: PasswordResetService,
  ) {}

  /**
   * Вход паролем. S5: IP-троттлинг 10/мин (доп. к per-identifier счётчику
   * неудач в AuthService.login: 5 неудач → lock 15 мин → 429). Неизвестный
   * email/phone проверяется по dummy-хешу — время ответа уравнено.
   */
  @Public()
  @Post('login')
  @Throttle({ default: { limit: 10, ttl: 60 } })
  @ApiBody({ schema: zodJsonSchema(loginSchema) })
  async login(
    @Body(zodPipe({ body: loginSchema })) dto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return deliverPair(res, await this.auth.login(dto, tokenMeta(req)));
  }

  /**
   * S6: саморегистрация — публичный роут, DoS-вектор: 3/час на IP (Redis-хранилище).
   * Сбой провижининга после INSERT компенсируется удалением сироты tenant+user
   * (TenantsService.registerOwner), поэтому повторные попытки не «загрязняют»
   * public.tenants занятыми slug'ами.
   */
  @Public()
  @Post('register')
  @Throttle({ default: { limit: 3, ttl: 3600 } })
  async register(
    @Body(zodPipe({ body: registerSchema })) dto: RegisterDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return deliverPair(res, await this.auth.register(dto, tokenMeta(req)));
  }

  /**
   * S3: refresh по httpOnly-cookie `refresh_token` (браузерный путь).
   * Тело `{refreshToken}` — легаси-фолбэк для не-браузерных клиентов.
   * Ответ: {accessToken} + новая cookie (ротация семьи).
   * CSRF-защита cookie-эндпоинта: обязателен X-Requested-With + Origin-whitelist.
   */
  @Public()
  @UseGuards(CookieCsrfGuard)
  @Post('refresh')
  @ApiBody({ schema: zodJsonSchema(refreshSchema) })
  async refresh(
    @Body(zodPipe({ body: refreshSchema })) dto: RefreshDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const token = readRefreshCookie(req) ?? dto.refreshToken;
    if (!token) {
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Нужен refresh-токен (cookie или тело запроса)');
    }
    const pair = await this.auth.refresh(token, tokenMeta(req));
    setRefreshCookie(res, pair.refreshToken);
    // T14.8: expiresIn — срок жизни нового access-токена (секунды).
    return { accessToken: pair.accessToken, expiresIn: pair.expiresIn };
  }

  /**
   * S3: logout гасит refresh-семью по httpOnly-cookie (тело — легаси-фолбэк).
   * Cookie гасится всегда; без токена — идемпотентный no-op.
   * CSRF-защита cookie-эндпоинта: обязателен X-Requested-With + Origin-whitelist.
   */
  @Public()
  @UseGuards(CookieCsrfGuard)
  @Post('logout')
  @ApiBody({ schema: zodJsonSchema(refreshSchema) })
  async logout(
    @Body(zodPipe({ body: refreshSchema })) dto: RefreshDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    const token = readRefreshCookie(req) ?? dto.refreshToken;
    clearRefreshCookie(res);
    if (token) await this.auth.logout(token);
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
    @Res({ passthrough: true }) res: Response,
  ) {
    return deliverPair(res, await this.auth.customerEntry(requireTenantSlug(req), dto, tokenMeta(req)));
  }

  /**
   * R1.2b: запрос OTP-кода входа (telegram привязанному, иначе email).
   * Tenant — из тела или ?tenant=. Код в ответе — только mock/dev окружения.
   */
  @Public()
  @Post('otp-request')
  @Throttle({ default: { limit: 10, ttl: 60 } })
  async otpRequest(@Body(zodPipe({ body: otpRequestSchema })) dto: OtpRequestDto) {
    return this.otp.request(dto.identifier, dto.email ?? null);
  }

  /** R1.2b: проверка кода → токены CUSTOMER (создание/находка после кода). */
  @Public()
  @Post('otp-verify')
  @Throttle({ default: { limit: 10, ttl: 60 } })
  async otpVerify(
    @Body(zodPipe({ body: otpVerifySchema })) dto: OtpVerifyDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const tenant = dto.tenant ?? optionalTenantSlug(req);
    return deliverPair(
      res,
      await this.otp.verify(dto.identifier, dto.code, tenant, { name: dto.name, email: dto.email ?? null }, tokenMeta(req)),
    );
  }

  /** Регистрация клиента витрины паролем (email + телефон + пароль). */
  @Public()
  @Post('customer-register')
  // S12: строгий IP-лимит — массовая регистрация аккаунтов (спам/флуд) закрыта;
  // легитимная регистрация — 1–2 попытки, 5/мин с запасом.
  @Throttle({ default: { limit: 5, ttl: 60 } })
  async customerRegister(
    @Body(zodPipe({ body: customerRegisterSchema })) dto: CustomerRegisterDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return deliverPair(res, await this.auth.customerRegister(requireTenantSlug(req), dto, tokenMeta(req)));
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