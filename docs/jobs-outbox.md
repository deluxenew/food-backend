# Outbox и фоновые джобы

## Outbox (transactional outbox)

Таблица `public.outbox_events` (`sequence bigserial`, `tenant_id`, `event_type`, `aggregate_type`,
`aggregate_id`, `payload jsonb`, `dispatched_at`).

**Гарантия:** строка вставляется в той же транзакции, что и изменение состояния
(`withTenantTx`). Никаких «событие отправился, а транзакция откатилась».

**Диспетчер** (`src/modules/outbox/outbox-dispatcher.ts`): `setInterval` каждые 1 с, батч 100,
`SELECT ... WHERE dispatched_at IS NULL ORDER BY sequence LIMIT 100 FOR UPDATE SKIP LOCKED`.
На каждое событие:

1. socket-рассылка: имя = `eventType` с `.`→`:` (`order.created` → `order:created`) в комнаты
   `tenant:{id}` (staff) и `platform` (для платформенных событий);
2. уведомление по маппингу `NOTIFICATION_MAP`:
   - `order.created` → шаблон `order_created`,
   - `order.status_changed` → `order_status_changed`,
   - `payment.paid` → `payment_paid`;
   клиент получает notification-job в очередь BullMQ (`notifications`).

После обработки `dispatched_at = now()` — минимум одна доставка (at-least-once);
клиенты с разрывом связи догоняют события через `sync:resume` (см. realtime.md).

## BullMQ (raw, без @nestjs/bullmq)

`src/jobs/queues.ts`:

| Очередь | Назначение | Retry |
|---|---|---|
| `notifications` | отправка web-push/email/sms по шаблону+каналам | 3 попытки, exponential 2s |
| `aggregation` | ночная агрегация статистики | 2 попытки, fixed 5s |

Repeatable-джоба: `aggregation/nightly`, cron `0 3 * * *` (в таймзоне `PLATFORM_TIMEZONE`).

**Воркер — отдельный процесс** (`src/worker.ts`, `node dist/worker.js`): JobsModule **не** входит
в AppModule, чтобы API-процесс не выполнял джобы. В docker-compose это сервис `worker`.

## Каналы уведомлений

`src/modules/notifications/`:

| Канал | Статус |
|---|---|
| WebPush (VAPID, `web-push`) | рабочий, ключи из env |
| Email (nodemailer) | рабочий; `SMTP_ENABLED=false` → только лог |
| SMS | заглушка MockSmsChannel (реальные провайдеры вне scope) |

Каждая отправка пишется в `tenant-схему notification_log`: `QUEUED → SENT|FAILED` по каналу.
Шаблоны — `public.notification_templates`, рендер — чистая функция `renderTemplate` (`{{var}}` подстановка),
покрыта unit-тестами.