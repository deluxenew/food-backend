# Мульти-тенантность

## Модель: schema-per-tenant

Одна БД, схема `public` (платформа) + по одной схеме `tenant_{slug}` на тенанта.

### public-схема (14 таблиц)

`tenants`, `users`, `tenant_schemas` (реестр), `outbox_events`, `ad_campaigns`, `ad_creatives`,
`notification_templates`, `notification_log`, `push_subscriptions`, `analytics_daily`, и др.
Схемы drizzle: `src/database/schema/public/*.ts`.

> Drizzle запрещает `pgSchema('public')` — используется shim `publicSchema = { table: pgTable, enum: pgEnum }`
> из `src/database/schema/public/tenants.ts`; таблицы создаются неквалифицированно внутри search_path.

### tenant-схемы (16 таблиц)

`tenant_settings`, `categories`, `products`, `product_modifiers`, `modifier_options`, `orders`,
`order_items`, `order_number_seq`, `payments`, `queue_items`, `couriers`, `delivery_orders`,
`stations`, `order_events`, и др. Все таблицы **неквалифицированы** — раннер применяет миграции
с `SET LOCAL search_path TO "tenant_{slug}", public`. FK на `public.users` квалифицирован явно.

Имя схемы всегда берётся **из БД** и проверяется regex `^tenant_[a-z0-9_]{1,48}$`
(`SCHEMA_NAME_PATTERN`) перед интерполяцией в search_path — никакого user-input в SQL.

## Резолв тенанта (middleware)

`src/common/middleware/tenant-resolution.middleware.ts`, приоритет:

1. **поддомен** `{slug}.TENANT_DOMAIN_SUFFIX` (в dev `*.localhost` резолвится браузером сам);
2. заголовок **`X-Tenant-Slug`**;
3. **`?tenant=slug`** — только `NODE_ENV=development` (иначе — раскрытие чужих тенантов в проде).

Результат кладётся в ALS-контекст (`requestContext`), оттуда — `@CurrentTenant()`.
Тенант не найден → `404 TENANT_NOT_FOUND`; `SUSPENDED` → `403 TENANT_SUSPENDED` (в guard'е).

Исключения из-под резолва: `/health/*`, `POST /payments/webhooks/:provider`
(тенант находится по `providerPaymentId` сканом ACTIVE-тенантов).

## withTenantTx

`src/database/with-tenant-tx.ts`:

```ts
await withTenantTx(tenantId, async (tx) => { /* запросы в search_path схемы тенанта */ });
```

Внутри — BEGIN, `SET LOCAL search_path = "tenant_{slug}", public`, выполнение fn, COMMIT/ROLLBACK.
Имя схемы читается из `public.tenants` (не из аргумента вызывающего).

## Миграции

Собственный раннер (`src/database/migration-runner.ts`) — не drizzle-kit:

- `src/database/migrations/public/*.sql` → схема `public`, один раз (tracked в `public.schema_migrations`);
- `src/database/migrations/tenant/*.sql` → **каждой** схеме тенанта (tracked в `{schema}.schema_migrations`);
- файлы исполняются внутри транзакции с нужным search_path;
- порядок — лексикографический по имени файла (`000_`, `001_`, ...);
- `MIGRATIONS_DIR` env — для Docker (путь внутри контейнера).

Команды: `npm run db:migrate`, `npm run db:seed`, `npm run tenant:create -- <slug>` (проект схемы
+ запись в `public.tenants` + регистрация в реестре).

## Изоляция: гарантии

- Все tenant-запросы идут через `withTenantTx`/tenant-пул с search_path — чужие строки физически не видны.
- E2E `test/e2e/tenant-isolation.e2e-spec.ts` (9 тестов): меню изолировано, заказ чужого товара
  отклонён, cross-tenant read отклонён, membership чужого тенанта → 403.

## Тарифы (plans)

`FREE | BASIC | BUSINESS | PREMIUM` в `public.tenants.plan`. Гейт фич — `PlanFeatureGuard`
(`@RequireFeature('delivery')` и т.п.), маппинг `FEATURE_MIN_PLAN`: menu=FREE, queue=BASIC,
delivery/ads=BUSINESS, analytics_extended=PREMIUM. Провал → `402 PLAN_FEATURE_REQUIRED`.