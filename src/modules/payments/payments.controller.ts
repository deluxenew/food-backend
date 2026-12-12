import { Body, Controller, Get, Headers, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { requireTenantId } from '../../common/tenant-required';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { PaymentsService } from './payments.service';
import { createPaymentSchema, type CreatePaymentDto } from './dto/payments.dto';

@Controller('payments')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  /** Создание платёжного интента (Idempotency-Key в заголовке — опционально). */
  @Public()
  @Post()
  async create(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Body(zodPipe({ body: createPaymentSchema })) dto: CreatePaymentDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.payments.createIntent(requireTenantId(tenant), {
      orderId: dto.orderId,
      method: dto.method,
      provider: dto.provider,
      idempotencyKey,
    });
  }

  /** История платежей точки (персонал). */
  @Get()
  @Roles('TENANT_OWNER', 'MANAGER', 'STAFF')
  async list(@CurrentTenant() tenant: { id: string } | undefined) {
    return this.payments.listPayments(requireTenantId(tenant));
  }

  @Get(':id')
  async get(@CurrentTenant() tenant: { id: string } | undefined, @Param('id') id: string) {
    return this.payments.getPayment(requireTenantId(tenant), id);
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