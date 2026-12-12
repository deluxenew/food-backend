import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { configuration } from '../../../config/configuration';
import type { CreateIntentInput, CreateIntentResult, PaymentProvider, WebhookResult } from './payment-provider';
import { verifyWebhookSignature } from './payment-provider';

/**
 * Mock-провайдер для dev/test: платёж "создаётся" мгновенно, оплата
 * подтверждается скриптом scripts/mock-pay.ts через webhook (HMAC-подпись).
 */
@Injectable()
export class MockPaymentProvider implements PaymentProvider {
  readonly name = 'mock';

  async createIntent(_input: CreateIntentInput): Promise<CreateIntentResult> {
    const providerPaymentId = `mock_${randomUUID()}`;
    return {
      providerPaymentId,
      confirmationUrl: `/api/v1/payments/mock/${providerPaymentId}/confirm`,
      autoPaid: configuration().MOCK_PAYMENTS_AUTO,
    };
  }

  async verifyWebhook(headers: Record<string, string | string[] | undefined>, rawBody: Buffer): Promise<WebhookResult> {
    const signature = headers['x-mock-signature'];
    if (typeof signature !== 'string' || !verifyWebhookSignature(rawBody, signature)) {
      return { valid: false, providerPaymentId: null, status: null, eventId: null };
    }
    try {
      const body = JSON.parse(rawBody.toString('utf8')) as {
        providerPaymentId?: string;
        status?: string;
        eventId?: string;
      };
      const status = body.status === 'succeeded' ? 'succeeded' : body.status === 'failed' ? 'failed' : null;
      return {
        valid: true,
        providerPaymentId: body.providerPaymentId ?? null,
        status,
        eventId: body.eventId ?? null,
      };
    } catch {
      return { valid: false, providerPaymentId: null, status: null, eventId: null };
    }
  }
}