import { Body, Controller, Get, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { Public } from '../../common/decorators/public.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { customerSchema, loginSchema, refreshSchema, registerSchema, type CustomerDto, type LoginDto, type RefreshDto, type RegisterDto } from './dto/auth.dto';
import { AuthService } from './auth.service';

function tokenMeta(req: Request): { userAgent?: string; ip?: string } {
  return { userAgent: req.headers['user-agent'], ip: req.ip };
}

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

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
   * Гостевой вход клиента: slug точки в query (?tenant=slug, dev-friendly),
   * телефон + имя в теле. Tenant не резолвится middleware — сервис сам проверяет.
   */
  @Public()
  @Post('customer-entry')
  async customerEntry(
    @Body(zodPipe({ body: customerSchema })) dto: CustomerDto,
    @Req() req: Request,
  ) {
    const slug = (req.query as Record<string, unknown>).tenant;
    if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/.test(slug)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Нужен query-параметр tenant (slug точки)');
    }
    return this.auth.customerEntry(slug, dto, tokenMeta(req));
  }
}