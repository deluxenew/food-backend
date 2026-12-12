/* eslint-disable no-console -- CLI-скрипт: консольный вывод это интерфейс. */
/**
 * Скрипт подтверждения mock-платежа (dev/test).
 *
 * Usage: npm run mock:pay -- <providerPaymentId> [succeeded|failed]
 *
 * Отправляет webhook на /api/v1/payments/webhooks/mock с валидной HMAC-подписью
 * (тот же секрет PAYMENTS_WEBHOOK_SECRET, что у сервера). Сервер найдёт платёж
 * по providerPaymentId и переведёт его в PAID/FAILED.
 */
import { randomUUID } from 'node:crypto';
import { configuration } from '../src/config/configuration';
import { signWebhook } from '../src/modules/payments/providers/payment-provider';

async function main(): Promise<void> {
  const [providerPaymentId, statusArg] = process.argv.slice(2);
  if (!providerPaymentId) {
    console.error('Usage: npm run mock:pay -- <providerPaymentId> [succeeded|failed]');
    process.exit(1);
  }
  const status = statusArg === 'failed' ? 'failed' : 'succeeded';
  const baseUrl = process.env.BASE_URL ?? `http://localhost:${configuration().PORT}`;

  const body = JSON.stringify({ providerPaymentId, status, eventId: randomUUID() });
  const rawBody = Buffer.from(body, 'utf8');

  const response = await fetch(`${baseUrl}/api/v1/payments/webhooks/mock`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-mock-signature': signWebhook(rawBody),
    },
    body: rawBody,
  });

  const text = await response.text();
  if (!response.ok) {
    console.error(`Webhook отклонён (${response.status}): ${text}`);
    process.exit(1);
  }
  console.log(`Платёж ${providerPaymentId} → ${status.toUpperCase()}`);
  console.log(text);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});