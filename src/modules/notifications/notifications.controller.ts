import { Body, Controller, Delete, Get, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { requireTenantId } from '../../common/tenant-required';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { NotificationsService } from './notifications.service';
import { TelegramService } from './telegram.service';
import { pushSubscribeSchema, pushUnsubscribeSchema, type PushSubscribeDto, type PushUnsubscribeDto } from './dto/notifications.dto';

const logQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });

@Controller('notifications')
export class NotificationsController {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly telegram: TelegramService,
  ) {}

  /** Регистрация push-подписки (гость или авторизованный клиент). */
  @Public()
  @Post('push-subscribe')
  async subscribe(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string } | undefined,
    @Body(zodPipe({ body: pushSubscribeSchema })) dto: PushSubscribeDto,
  ) {
    await this.notifications.subscribePush({
      tenantId: requireTenantId(tenant),
      customerId: dto.customerId ?? null,
      userId: user?.id ?? null,
      endpoint: dto.endpoint,
      p256dh: dto.p256dh,
      auth: dto.auth,
    });
    return { ok: true };
  }

  /** Отписка по endpoint (query-параметр). */
  @Public()
  @Delete('push-subscribe')
  async unsubscribe(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Query(zodPipe({ query: pushUnsubscribeSchema })) dto: PushUnsubscribeDto,
  ) {
    await this.notifications.unsubscribePush(requireTenantId(tenant), dto.endpoint);
    return { ok: true };
  }

  /** Журнал уведомлений точки (персонал). */
  @Roles('TENANT_OWNER', 'MANAGER', 'STAFF')
  @Get()
  async log(@CurrentTenant() tenant: { id: string } | undefined, @Query(zodPipe({ query: logQuerySchema })) query: { limit: number }) {
    return this.notifications.listLog(requireTenantId(tenant), query.limit);
  }

  /**
   * R1.2a: ссылка привязки Telegram для СВОЕГО аккаунта (любая роль с JWT).
   * Токен подписан (HMAC, TTL 15 мин, одноразовый); без BOT_TOKEN — 422.
   */
  @Post('telegram/link')
  @Throttle({ default: { limit: 5, ttl: 60 } })
  async telegramLink(@CurrentUser() user: { id: string; role: string; tenantId: string | null } | undefined) {
    if (!user?.id) throw new AppError(ErrorCode.UNAUTHORIZED, 'Требуется авторизация');
    return this.telegram.createLinkToken({ id: user.id, role: user.role, tenantId: user.tenantId ?? null });
  }

  /** R1.2a: статус привязки своего аккаунта (chatId наружу не отдаётся). */
  @Get('telegram/status')
  async telegramStatus(@CurrentUser() user: { id: string } | undefined) {
    if (!user?.id) throw new AppError(ErrorCode.UNAUTHORIZED, 'Требуется авторизация');
    return this.telegram.status(user.id);
  }

  /** R1.2a: отвязка Telegram своего аккаунта. */
  @Delete('telegram/link')
  async telegramUnlink(@CurrentUser() user: { id: string } | undefined) {
    if (!user?.id) throw new AppError(ErrorCode.UNAUTHORIZED, 'Требуется авторизация');
    await this.telegram.unlink(user.id);
    return { ok: true };
  }
}