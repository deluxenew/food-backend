import { Body, Controller, Get, Headers, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OptionalAuth, Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { requireTenantId } from '../../common/tenant-required';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { uuidParamSchema } from './dto/payments.dto';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { PaymentsService } from './payments.service';
import { createPaymentSchema, type CreatePaymentDto } from './dto/payments.dto';

@Controller('payments')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  /**
   * Создание платёжного интента (Idempotency-Key в заголовке — опционально).
   * S2: JWT опционален; гость платит ТОЛЬКО по своему заказу (?token= —
   * customerAccessToken), персонал — по JWT. Без доказательства — 403.
   */
  @OptionalAuth()
  @Post()
  async create(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Body(zodPipe({ body: createPaymentSchema })) dto: CreatePaymentDto,
    @CurrentUser() user: { role: string } | undefined,
    @Query('token') token: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.payments.createIntent(requireTenantId(tenant), {
      orderId: dto.orderId,
      method: dto.method,
      provider: dto.provider,
      idempotencyKey,
    }, {
      userRole: user?.role ?? null,
      token: typeof token === 'string' ? token : null,
    });
  }

  /** История платежей точки (персонал). */
  @Get()
  @Roles('TENANT_OWNER', 'MANAGER', 'STAFF')
  async list(@CurrentTenant() tenant: { id: string } | undefined) {
    return this.payments.listPayments(requireTenantId(tenant));
  }

  /**
   * Платёж: персонал — любой (JWT); гость — только по customerAccessToken
   * заказа этого платежа (?token=). S2: закрывает IDOR в границе роли.
   */
  @OptionalAuth()
  @Get(':id')
  async get(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id', zodPipe({ param: uuidParamSchema })) id: string,
    @CurrentUser() user: { role: string } | undefined,
    @Query('token') token: string | undefined,
  ) {
    return this.payments.getPayment(requireTenantId(tenant), id, {
      userRole: user?.role ?? null,
      token: typeof token === 'string' ? token : null,
    });
  }
}

/**
 * Webhook платёжного провайдера.
 * Провайдер отправляет JSON + HMAC-подпись в заголовке x-payment-signature.
 * Подпись сверяется с rawBody (express.json verify → req.rawBody).
 * Тенант ищется по providerPaymentId (webhook не несёт заголовков тенанта).
 */
@Controller('payments/webhooks')
export class PaymentsWebhookController {
  constructor(private readonly payments: PaymentsService) {}

  @Public()
  @Post(':provider')
  async webhook(@Param('provider') providerName: string, @Req() req: Request, @Body() body: unknown) {
    const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(body ?? {}), 'utf8');
    const headers = req.headers as Record<string, string | string[] | undefined>;
    const provider = this.payments.getProvider(providerName);
    const result = await provider.verifyWebhook(headers, rawBody);
    if (!result.valid || !result.providerPaymentId || !result.status) {
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Невалидный webhook провайдера');
    }
    return this.payments.handleWebhookByProviderId(result.providerPaymentId, result.status);
  }
}
