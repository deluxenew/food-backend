# Платежи

## Дизайн: провайдер-интерфейс

`src/modules/payments/providers/payment-provider.ts`:

```ts
interface PaymentProvider {
  readonly name: string;
  createIntent(input: CreateIntentInput): Promise<CreateIntentResult>;
  verifyWebhook(headers, rawBody: Buffer): Promise<WebhookResult>;
}
```

Реализации (`payments.module.ts` регистрируют их по имени):

| Провайдер | Статус |
|---|---|
| `mock` | **рабочий** — dev/test, никаких внешних сервисов |
| `yookassa` | заглушка: createIntent → `502 PAYMENT_PROVIDER_ERROR`; TODO реальный адаптер |
| `cloudpayments` | заглушка по той же схеме; TODO |

Заглушки — честные: dev-режим не притворяется рабочим провайдером.

## Mock-провайдер

- `POST /payments { orderId, method: 'ONLINE', provider?: 'mock' }` → интент со статусом `PENDING`,
  `providerPaymentId = mock_<uuid>`, `confirmationUrl`.
  **S2:** гостю нужен `?token=` — customerAccessToken СВОЕГО заказа (иначе 403);
  Idempotency-Key защищён unique-индексом `(tenant_id, idempotency_key)` (миграция 010) —
  race двух одинаковых ключей возвращает уже созданный интент, а не дубль.
- Подтверждение: `POST /api/v1/payments/webhooks/mock` с телом
  `{ providerPaymentId, status: 'succeeded'|'failed', eventId }` и заголовком
  **`x-mock-signature`** = HMAC-SHA256(`PAYMENTS_WEBHOOK_SECRET`, rawBody).
- Сервер сверяет подпись по **rawBody** (`express.json({ verify })` → `req.rawBody`), затем находит
  платёж сканом ACTIVE-тенантов по `providerPaymentId` (webhook не несёт тенант-заголовки) и
  переводит в `PAID`/`FAILED`. Дубликаты `eventId` игнорируются (идемпотентность вебхука).
- `MOCK_PAYMENTS_AUTO=true` — платёж подтверждается автоматически сразу при создании
  (удобно для e2e/ smoke-тестов витрины).

## Смоук-скрипт

```bash
npm run mock:pay -- <providerPaymentId> [succeeded|failed]
```
Скрипт (`scripts/mock-pay.ts`) сам подписывает тело и шлёт webhook; в ответе печатает новый статус.

## Связь с заказом

- `PAID` → outbox `payment.paid` → realtime `payment:paid`; заказ может переходить дальше.
- `FAILED` → заказ не блокируется (оплата не обязательна для Takeaway/Cash).
- Интент хранится в tenant-схеме (`payments`), сумма — строка `"500.00"` в API.

## Real-провайдеры (roadmap)

YooKassa/CloudPayments — только через те же два метода интерфейса. Требования реального адаптера:
HMAC/IP-allowlist на webhook, retry-идемпотентность по `eventId`, суммы в минорных единицах
провайдера ↔ копейки. Никаких платных SDK в текущем scope — по ТЗ.