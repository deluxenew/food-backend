# Архитектура

## Стиль: модульный монолит

Один процесс NestJS 11, модули в `src/modules/*`. Межмодульные импорты репозиториев **запрещены** —
arch-тест (`test/architecture/boundaries.spec.ts`) падает, если модуль импортирует чужой repo/service
вне allowlist. Разрешено: общие сервисы (`outbox.service`), гейтвеи realtime, `tenants.service`
(резолв тенанта — фундамент для всех), DTO auth.

Правила слоёв (тоже в arch-тесте):
- `src/common`, `src/config`, `src/database` никогда не импортируют `src/modules`;
- в `package.json` нет запрещённых зависимостей (bcrypt/argon2/sharp/Prisma/TypeORM/mongoose).

## Слои запроса

```
HTTP → ThrottlerGuard → JwtAuthGuard → RolesGuard → TenantMembershipGuard → PlanFeatureGuard
     → TimeoutInterceptor → AuditInterceptor → IdempotencyInterceptor → EnvelopeInterceptor
     → Controller (zodPipe) → Service (withTenantTx) → drizzle → PG
```

Порядок глобальных guard'ов задан в `app.module.ts` через `APP_GUARD` (Throttler → Jwt → Roles →
Membership → PlanFeature). `SUPER_ADMIN` обходит membership-проверку; `SUSPENDED`-тенант → `403`
на любом tenant-роуте.

`@OptionalAuth()` — для роутов со смешанным доступом (например `GET /orders/:id`): без токена —
анонимный проход, с валидным токеном — пользователь в контексте.

Интерцепторы: Timeout → Audit → Idempotency → Envelope. Envelope оборачивает результат в `{data, meta}`
(кроме случаев, когда результат уже содержит ключ `data`, либо `null`).

## Деньги

Везде целые копейки в БД (`bigint`). Хелперы — `src/common/money/money.ts`:
`kopecksToRubbles(n) → "250.00"`, `rubblesToKopecks("250.00") → 25000`. Никаких float.

Парсинг денег в DTO — zod: строка `^\d+\.\d{2}$` либо целое число копеек (в админке).

## Пароли

`node:crypto` scrypt (N=32768, r=8, p=1, maxmem 64 MiB) — `src/common/security/password.ts`.
Формат хэша: `scrypt$N$r$p$salt$hash`. bcrypt/argon2 запрещены (нативные модули).

## Абстракция хранилища файлов

`src/common/storage/` — интерфейс `StorageProvider` (upload/get/delete/exists/getPublicUrl/
getSignedUrl) и две реализации:
- `LocalStorageProvider` — диск `UPLOAD_DIR`, статика `/uploads` (main.ts, CORP cross-origin);
  публичный URL `${API_PUBLIC_URL}/uploads/<key>`; «подписанных» ссылок нет — локальная статика публична;
  ключи валидируются от path traversal («..» → VALIDATION_ERROR).
- `YandexCloudStorageProvider` — Яндекс.Облако Object Storage через `@aws-sdk/client-s3`
  (чистый JS, без нативной компиляции): `forcePathStyle: true`, `ACL: 'public-read'` на объектах,
  публичный URL `<endpoint>/<bucket>/<key>`, signed URL через `@aws-sdk/s3-request-presigner`.

Выбор провайдера — env `STORAGE_PROVIDER` (`local` | `yandex_cloud`) в `StorageModule`
(фабрика `createStorageProvider`), DI-токен `STORAGE_PROVIDER`. При `yandex_cloud` env-схема
(superRefine) требует бакет и ключи сервис-аккаунта — fail-fast на старте.
Ключи файлов префиксуются тенантом: `tenant-<tenantId>/<category>/<uuid>.<ext>` — изоляция
на уровне путей; все изображения публичны на чтение, запись/удаление — только через
сервис-аккаунт платформы (клиенты не имеют ключей облака).
Арх-правило (`test/architecture/storage-boundary.spec.ts`): контроллеры НЕ импортируют
`src/common/storage/**` — провайдер инжектится только в DI-сервисы.

Потребители провайдера (фаза 3):
- `FilesService` (`modules/files`) — фото меню и менеджер файлов тенанта: объект в
  провайдере + строка реестра (tenant-схема, `withTenantTx`); ключ `tenant-<tid>/<category>/…`.
  `POST /admin/menu/uploads` больше не пишет на диск напрямую (`MenuUploadService` удалён);
  `imageId` товара резолвится в `imageUrl` в той же транзакции, что и запись товара.
- `AvatarUploadService` (`modules/auth`) — аватары: стабильный ключ `avatars/<userId>.<ext>`
  БЕЗ тенантового префикса и БЕЗ строки реестра (контент public-пользователя;
  `public.users.tenantId` nullable — SUPER_ADMIN без тенанта; перезапись фиксированного слота).
  Отклонение от спеки (`tenant-<tid>/avatar/<userId>.<ext>`) задокументировано в security.md.

## ID и время

- Все id — uuid v4 (`defaultRandom()` в drizzle, `uuid` в SQL-миграциях).
- Время — `timestamptz`, в API — ISO-8601 строки.
- Номер заказа — счётчик `order_number_seq` через `UPDATE ... RETURNING` (без гонок).

## Тесты

| Набор | Команда | Что покрывает |
|---|---|---|
| unit | `npm run test` | money, geo, state machine, pricing, renderer (чистые функции) |
| arch | `npm run test:arch` | границы модулей, запрещённые зависимости |
| e2e | `npm run test:e2e` | реальный Nest + PG + Redis (ephemeral port), изоляция тенантов |

e2e идёт под `unplugin-swc` (`vitest.e2e.config.ts`): esbuild не эмитит decorator metadata,
и Nest DI получает `undefined` для Reflector/JwtService. Dev-рантайм (nest start/tsx) не затронут.

## Струк каталогов

```
src/
  common/       ошибки, конверты, guards, interceptors, pipes, middleware, money, geo, security
  config/       zod-схема env, configuration(), dotenv
  database/     schema/public/*, schema/tenant/*, migrations/{public,tenant}/*.sql,
                migration-runner, with-tenant-tx, seed.ts
  modules/      auth, tenants, menu, orders, payments, queue, delivery, courier(в delivery),
                notifications, ads, analytics, realtime, outbox, health(роутер в main.ts)
  jobs/         queues.ts + processors (worker.ts — отдельный процесс)
  main.ts       bootstrap API
  worker.ts     bootstrap BullMQ-воркера
```