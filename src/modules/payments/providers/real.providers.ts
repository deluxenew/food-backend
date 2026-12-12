import { Injectable } from '@nestjs/common';
import { AppError, ErrorCode } from '../../../common/errors/app-error';
import type { CreateIntentInput, CreateIntentResult, PaymentProvider, WebhookResult } from './payment-provider';

/**
 * TODO: реальный адаптер ЮKassa (API + webhook с IP-allowlist).
 * Заглушка: явный 502, чтобы dev-режим не притворялся рабочим провайдером.
 */
@Injectable()
export class YooKassaProvider implements PaymentProvider {
  readonly name = 'yookassa';

  async createIntent(_input: CreateIntentInput): Promise<CreateIntentResult> {
    throw new AppError(ErrorCode.PAYMENT_PROVIDER_ERROR, 'Провайдер YooKassa не настроен (адаптер-заглушка)');
  }

  async verifyWebhook(_headers: Record<string, string | string[] | undefined>, _rawBody: Buffer): Promise<WebhookResult> {
    return { valid: false, providerPaymentId: null, status: null, eventId: null };
  }
}

/**
 * TODO: реальный адаптер CloudPayments (Merchant API + check).
 * Заглушка по той же причине, что и YooKassaProvider.
 */
@Injectable()
export class CloudPaymentsProvider implements PaymentProvider {
  readonly name = 'cloudpayments';

  async createIntent(_input: CreateIntentInput): Promise<CreateIntentResult> {
    throw new AppError(ErrorCode.PAYMENT_PROVIDER_ERROR, 'Провайдер CloudPayments не настроен (адаптер-заглушка)');
  }

  async verifyWebhook(_headers: Record<string, string | string[] | undefined>, _rawBody: Buffer): Promise<WebhookResult> {
    return { valid: false, providerPaymentId: null, status: null, eventId: null };
  }
}