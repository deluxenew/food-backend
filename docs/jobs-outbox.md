# Outbox и фоновые джобы

## Outbox (transactional outbox)

Таблица `public.outbox_events` (`sequence bigserial`, `tenant_id`, `event_type`, `aggregate_type`,
`aggregate_id`, `payload jsonb`, `dispatched_at`, `attempts`, `last_error`, `status`;
T08: `status` — `'pending'|'dead'`, дефолт `'pending'`; миграция public `009_outbox_dead_letter.sql`).

**Гарантия:** строка вставляется в той же транзакции, что и изменение состояния
(`withTenantTx`). Никаких «событие отправился, а транзакция откатилась».

**Диспетчер** (`src/modules/outbox/outbox-dispatcher.ts`): `setInterval` каждые 1 с, батч 100,
`SELECT ... WHERE dispatched_at IS NULL AND status = 'pending' ORDER BY sequence LIMIT 100`.
Весь драйн — в **одной транзакции** с `pg_try_advisory_xact_lock(420001::bigint)`: из нескольких инстансов приложения
драйнит только один, инстанс-конкурент пропускает проход без блокировки. На каждое событие:

1. socket-маршрутизация (таблица получателей — `docs/realtime.md`):
   - `/staff` (комната `tenant:{id}`) — полный payload;
   - `menu.updated` (aggregateType `menu`, aggregateId = тенант; payload `{entity, id, action}`)
     — изменения меню админом; уходит только в `/staff`: orderId нет → проекции на `/client` не будет;
   - `/client` (комната `order:{orderId}`) — только проекции whitelist; `queue.updated`
     раскладывается fan-out'ом по `positions[]` → `order:queue_position` (не зависит от
     orderId строки: aggregateId queue-события — тенант);
   - `/platform` (комната `platform`) — глобальные события (`tenantId IS NULL`);
2. уведомление по маппингу `NOTIFICATION_MAP`:
   - `order.created` → шаблон `order_created`,
   - `order.status_changed` → `order_status_changed`,
   - `payment.paid` → `payment_paid`,
   - `queue.order_ready` → `order_ready` (customerId в payload нет —
     `NotificationsService.send` резолвит его из заказа по `vars.orderId`;
     гостевой заказ — уведомление пропускается);
   клиент получает notification-job в очередь BullMQ (`notifications`) с jobId `evt-{id}`
   (дедупликация повторного драйна; `:` в jobId BullMQ запрещён — от формат `evt:id`).
3. Telegram (R1.2a): события `order.created`/`order.status_changed` дополнительно уходят
   `TelegramService.handleOrderEvent` — владельцам тенанта, клиенту заказа и его курьеру
   с привязанным chatId. Идемпотентность по `notification_log.event_id` (SENT не дублируется,
   FAILED повторяется при редрайне); ошибка отправки бросается в диспетчер (break-on-error =
   retry следующим опросом). Без `TELEGRAM_BOT_TOKEN` транспорт — mock (no-op), бот не стартует.
4. file-cleanup (фаза 3 «Файлы в облаке»): `file.deleted` → задача `{key, tenantId}`
   в очередь BullMQ `file-cleanup` с jobId `evt-{id}` (дедупликация повторного драйна);
   воркер физически удаляет объект из провайдера хранилища (`storage.delete` идемпотентен:
   объект отсутствует — успех). Ключ берётся из payload (записан в той же транзакции,
   что и soft-delete строки реестра `files`); payload без key — задача не ставится
   (защитная ветка, событие всё равно маркируется dispatched).

**Break-on-error + dead-letter (T08)**: ошибка события — `attempts += 1`, `last_error = сообщение`.

- **Транзиентная ошибка** (`attempts < OUTBOX_MAX_ATTEMPTS`, env zod, дефолт 10): пачка
  прерывается (head-of-line blocking — осознанный трейд-офф): остаток ждёт следующего дренажа,
  гарантия порядка sequence сохраняется (N+1 не обрабатывается раньше успешного N); событие
  повторяется на редрайне опроса.
- **Попытки исчерпаны** (`attempts >= OUTBOX_MAX_ATTEMPTS`): `status = 'dead'`, pino error,
  цикл **продолжается** — «ядовитое» событие больше не останавливает outbox всей платформы
  (все тенанты). Dead-событие пропускается выборкой (`status = 'pending'`).
  **Trade-off порядка:** dead пропускается; порядок sequence сохраняется для живых событий
  (транзиентные ошибки по-прежнему блокируют head-of-line, пока не «отравятся»).

**Разбор/реплей dead-событий** (вручную, после исправления причины):

```sql
-- Мониторинг: сколько событий застряло в dead.
SELECT count(*) FROM public.outbox_events WHERE status = 'dead';
-- Детали: eventType/aggregate/последняя ошибка.
SELECT id, event_type, aggregate_id, attempts, last_error
FROM public.outbox_events WHERE status = 'dead' ORDER BY sequence;
-- Реплей: вернуть в очередь (ат-least-once; обработчики идемпотентны).
UPDATE public.outbox_events
SET status = 'pending', attempts = 0, last_error = NULL, dispatched_at = NULL
WHERE id = <id>;
```

После обработки `dispatched_at = now()` — минимум одна доставка (at-least-once);
клиенты с разрывом связи догоняют события через `sync:resume` (см. realtime.md).

## BullMQ (raw, без @nestjs/bullmq)

`src/jobs/queues.ts`:

| Очередь | Назначение | Retry |
|---|---|---|
| `notifications` | отправка web-push/email/sms по шаблону+каналам | 3 попытки, exponential 2s |
| `aggregation` | ночная агрегация статистики | 2 попытки, fixed 5s |
| `cleanup` | ночная очистка истёкших технических строк (public-схема) | без retry (идемпотентные DELETE) |
| `file-cleanup` | физическое удаление объектов хранилища по outbox `file.deleted` (фаза 3) | 3 попытки, exponential 5s (delete идемпотентен) |

Repeatable-джобы: `aggregation/nightly`, cron `0 3 * * *`; `cleanup`, cron `30 4 * * *`
(в таймзоне `PLATFORM_TIMEZONE`). jobId `nightly-cleanup` — повторная регистрация repeat'а
не дублирует задачу.

**Воркер — отдельный процесс** (`src/worker.ts`, `node dist/worker.js`): JobsModule **не** входит
в AppModule, чтобы API-процесс не выполнял джобы. В docker-compose это сервис `worker`.

## Cleanup (`src/jobs/cleanup-job.ts`)

Ночная очистка истёкших технических строк (public-схема), cron `30 4 * * *`:

| Таблица | Что удаляется | Retention |
|---|---|---|
| `idempotency_keys` | записи с истёкшим `expiresAt` (TTL 24 ч) | 24 ч — сюда же попадают брошенные «в процессе» ключи после TTL |
| `refresh_tokens` | истёкшие ИЛИ отозванные/ротированные старше 30 дней | 30 дней после истечения/отзыва (окно аудита) |
| `password_reset_tokens` | использованные ИЛИ истёкшие старше 1 дня | 1 день |
| `outbox_events` | обработанные (`dispatchedAt IS NOT NULL`) старше 7 дней | 7 дней (окно `sync:resume`) |

Каждый DELETE атомарен; таблицы независимы — общая транзакция не нужна. Результат — счётчики
по таблицам (`CleanupResult`), логируются процессором. В e2e cleanup не запускается
(cron не ждём) — поведение проверяется юнит-логикой и TTL-семантикой ключей.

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