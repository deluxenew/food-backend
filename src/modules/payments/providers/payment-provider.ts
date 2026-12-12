import { createHmac, timingSafeEqual } from 'node:crypto';
import { configuration } from '../../../config/configuration';

export interface CreateIntentInput {
  paymentId: string;
  tenantId: string;
  orderId: string | null;
  amountKopecks: number;
  description: string;
}

export interface CreateIntentResult {
  providerPaymentId: string;
  confirmationUrl: string | null;
  /** Mock-режим: платёж можно пометить оплаченным сразу. */
  autoPaid: boolean;
}

export interface WebhookResult {
  valid: boolean;
  providerPaymentId: string | null;
  status: 'succeeded' | 'failed' | null;
  eventId: string | null;
}

/** Контракт платёжного провайдера (mock + реальные адаптеры). */
export interface PaymentProvider {
  readonly name: string;
  createIntent(input: CreateIntentInput): Promise<CreateIntentResult>;
  verifyWebhook(headers: Record<string, string | string[] | undefined>, rawBody: Buffer): Promise<WebhookResult>;
}

/** HMAC-SHA256 подписи вебхуков (единый секрет PAYMENTS_WEBHOOK_SECRET). */
export function signWebhook(rawBody: Buffer): string {
  return createHmac('sha256', configuration().PAYMENTS_WEBHOOK_SECRET).update(rawBody).digest('hex');
}

export function verifyWebhookSignature(rawBody: Buffer, signature: string): boolean {
  const expected = Buffer.from(signWebhook(rawBody), 'utf8');
  const actual = Buffer.from(signature, 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}