import { Body, Controller, Post, Query, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { setRefreshCookie } from '../../common/http/refresh-cookie';
import { DeliveryService, type CourierRegisterResponse } from './delivery.service';
import { courierRegisterSchema, type CourierRegisterDto } from './dto/courier-onboarding.dto';

function tokenMeta(req: Request): { userAgent?: string; ip?: string } {
  return { userAgent: req.headers['user-agent'], ip: req.ip };
}

/**
 * K1: ПУБЛИЧНАЯ саморегистрация курьера (POST /api/v1/courier/register).
 * Отдельный контроллер без классовых @Roles/@RequireFeature: ручка доступна
 * без JWT (как auth/customer-register), а остальные /courier/* ручки — в
 * CourierController с ролью COURIER и фичей delivery.
 *
 * Tenant: ?tenant=slug (как у customer-register) либо контекст из
 * TenantResolutionMiddleware (X-Tenant-Slug/поддомен; для /courier путь
 * middleware резолвит тенант всегда).
 */
@Controller('courier')
export class CourierRegistrationController {
  constructor(private readonly delivery: DeliveryService) {}

  @Public()
  @Post('register')
  // Публичная регистрация — DoS-вектор; лимит мягче auth-лимита, но спам закрыт.
  @Throttle({ default: { limit: 10, ttl: 60 } })
  async register(
    @Body(zodPipe({ body: courierRegisterSchema })) dto: CourierRegisterDto,
    @Query('tenant') tenantSlug: string | undefined,
    @CurrentTenant() tenant: { id: string; status?: string } | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Omit<CourierRegisterResponse, 'refreshToken'>> {
    const result = await this.delivery.registerCourier(dto, tokenMeta(req), {
      slug: typeof tenantSlug === 'string' && tenantSlug.length > 0 ? tenantSlug : undefined,
      contextTenantId: tenant?.id,
      contextTenantStatus: tenant?.status,
    });

    // Как в AuthController: refresh уходит в httpOnly-cookie и не остаётся в JSON.
    setRefreshCookie(res, result.refreshToken);
    const { refreshToken: _refreshToken, ...body } = result;
    return body;
  }
}
