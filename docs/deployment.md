# Deployment

## Локальная разработка (без Docker для API)

```bash
# 1. Инфраструктура
docker compose up -d postgres redis

# 2. Конфиг
copy .env.example .env        # и заменить секреты

# 3. Миграции + сид
npm install
npm run db:migrate
npm run db:seed

# 4. Запуск
npm run start:dev              # API на :4000 (watch)
npm run start:worker           # BullMQ-воркер (отдельный процесс)
```

Проверка: `curl localhost:4000/health/ready` → `{"status":"ok",...}`, Swagger — `localhost:4000/api/docs`.

## Docker (полный стек)

```bash
docker compose up -d --build
# миграции из контейнера api (собранный бандл лежит в dist/src):
docker compose exec api node dist/src/database/migrate.js
```

Сервисы `docker-compose.yml`:

| Сервис | Образ/команда | Порты | Примечание |
|---|---|---|---|
| postgres | postgres:16-alpine | 5432 | volume `pgdata`, healthcheck pg_isready |
| redis | redis:7-alpine | 6379 | volume `redisdata` |
| api | build `.`, `node dist/main.js` | 4000 | env_file `.env`, DATABASE_URL/REDIS_URL переопределены на сервисные hostname |
| worker | `node dist/worker.js` | — | тот же образ, отдельный процесс джоб |

В контейнере путь к SQL-миграциям задаётся через `MIGRATIONS_DIR` (см. Dockerfile).
`docker-compose.test.yml` — изолированный стек для e2e (ephemeral БД/Redis).

## Миграции и новый тенант

```bash
npm run db:migrate                       # public + все tenant-схемы
npm run tenant:create -- new-slug        # проект схемы tenant_new_slug + запись в public.tenants
npm run db:seed                          # идемпотентный демо-сид
```

Сид идемпотентен: повторный запуск не дублирует данные (upsert-логика в `src/database/seed.ts`).

## Окно деплоя: ключи идемпотентности (T03)

Скоуп вызывающего в `idempotency_keys` менялся дважды: S14 (без скоупа →
sha256(Authorization)) и T03 (sha256 токена → `u:<userId>`). Строки старых
форматов после деплоя недостижимы для новых инстанций: ретрай с тем же
`Idempotency-Key`, который пересекает границу деплоя (старая инстанция
сохранила ответ под старым скоупом, новая ищет под скоупом userId), промахнётся
по replay и создаст **дубль заказа**. Окно — время rolling-деплоя (секунды-
минуты), кейс редкий (требует ретрай клиента ровно в этом окне), TTL ключей
24 ч. При нулевом простое: деплоить вне пик и не откатывать версию
интерцептора между пиками; подробности — `docs/security.md` (S14/T03).

## Переменные окружения

Полный список — `.env.example`; валидация — zod-схема в `src/config/configuration.ts`
(при старте процесс падает с понятным списком ошибок, а не живёт с кривым env).
Ключевое:

| Переменная | Дефолт | Смысл |
|---|---|---|
| `DATABASE_URL` | postgres://app:app@localhost:5432/shawarma | PG |
| `REDIS_URL` | redis://localhost:6379 | Redis (throttler, adapter, BullMQ) |
| `JWT_ACCESS_SECRET` / `JWT_ACCESS_TTL` | change-me / 15m | access-JWT. **S9**: в production обязателен собственный секрет ≥32 символов (плейсхолдеры `change-me`/`placeholder` запрещены) — fail-fast при старте |
| `REFRESH_TTL_DAYS` | 7 | срок refresh |
| `TENANT_DOMAIN_SUFFIX` | localhost | поддомены тенантов |
| `MOCK_PAYMENTS` | true | mock-провайдер |
| `MOCK_PAYMENTS_AUTO` | false | авто-подтверждение платежей |
| `PAYMENTS_WEBHOOK_SECRET` | dev-secret | HMAC вебхуков |
| `VAPID_*` | — | web-push |
| `SMTP_ENABLED` | false | email-канал (лог вместо отправки) |
| `RATE_LIMIT_ENABLED` | true | throttler |
| `SWAGGER_ENABLED` | пусто (auto) | **S11**: Swagger `/api/docs` — в production выключен, в dev/test включён; `true`/`false` — явно |
| `TRUST_PROXY` | пусто (не задавать) | **S11**: Express trust proxy — число hops / `true` / `false`. Только за доверенным реверс-прокси (nginx/traefik): `TRUST_PROXY=1` при одном прокси. При прямом доступе НЕ задавать — X-Forwarded-For подделывается и IP-лимиты (throttler, login brute-force) обходятся. Кривое значение → fail-fast при старте |
| `MIGRATIONS_DIR` | — | путь к SQL в Docker |
| `STORAGE_PROVIDER` | local | провайдер хранилища файлов: `local` (диск `UPLOAD_DIR`, статика `/uploads`) или `yandex_cloud` (Яндекс.Облако Object Storage) |
| `YANDEX_CLOUD_BUCKET` | — | бакет Object Storage; **обязателен** при `STORAGE_PROVIDER=yandex_cloud` (fail-fast env-схемой) |
| `YANDEX_CLOUD_REGION` / `YANDEX_CLOUD_ENDPOINT` | ru-central1 / https://storage.yandexcloud.net | регион и эндпоинт Object Storage |
| `YANDEX_CLOUD_ACCESS_KEY_ID` / `YANDEX_CLOUD_SECRET_ACCESS_KEY` | — | статический access-key сервис-аккаунта `storage-sa-6ce96e82` (роль `storage.editor`, скоуп — только бакет платформы); **обязательны** при `yandex_cloud` |
| `YANDEX_CLOUD_BILLING_TOKEN` | — (монитор выключен) | фаза 5: IAM-токен сервис-аккаунта `platform-billing-monitor` — ежедневный мониторинг баланса Billing API (cron 09:00). Не задан → проверка пропускается. **Внимание:** IAM-токен живёт ≤12 ч — статический токен в `.env` истекает (см. «Мониторинг баланса») |

### Яндекс.Облако Object Storage (STORAGE_PROVIDER=yandex_cloud)

Предусловки (консоль [console.yandex.cloud](https://console.yandex.cloud), корпоративный аккаунт платформы):

1. Бакет `shawarma-platform-files` (регион `ru-central1`).
2. Публичное чтение: политика бакета — анонимный пользователь, действие `Objects:GetObject`
   (изображения раздаются без авторизации; запись — только сервис-аккаунт).
3. Сервис-аккаунт `storage-sa-6ce96e82` с ролью `storage.editor` на бакет
   (создан 2026-12-23; в консоли — «Выбранные бакеты» → только `shawarma-platform-files`,
   least privilege: ключ не может листить остальные бакеты — код обращается к бакету
   напрямую по ключам `tenant-<tenantId>/...`).
4. Статический access-key сервис-аккаунта → `YANDEX_CLOUD_ACCESS_KEY_ID` / `YANDEX_CLOUD_SECRET_ACCESS_KEY`
   (секреты НЕ коммитятся; в `.env` и CI-secrets).
5. Индивидуальные аккаунты облака для тенантов НЕ создаются: все тенанты работают через
   корпоративный аккаунт платформы, изоляция — префиксы ключей `tenant-<tenantId>/...`.

### Мониторинг баланса и квота хранилища (фаза 5)

- **Баланс облака (платформа).** При заданном `YANDEX_CLOUD_BILLING_TOKEN`
  JobsModule поднимает очередь `billing-monitor`: repeat-джоба **09:00 ежедневно**
  читает `GET https://billing.api.cloud.yandex.net/billing/v1/billingAccounts`
  (Bearer-токен сервис-аккаунта `platform-billing-monitor`, timeout 10с) и при
  суммарном балансе **< 500 ₽** шлёт telegram-алерт привязанным SUPER_ADMIN
  (прямая отправка, без строки notification_log: у платформы нет тенанта).
  Баланс недоступен/не разобран → только warn-лог, БЕЗ алерта и БЕЗ retry
  («нет данных» ≠ «баланс 0»). Без токена джоба не ставится — мониторинг выключен.
  Автосписания/авто-пополнения НЕТ — только оповещение владельца.
  **Роль и токен:** доступ к Billing API даёт роль `billing.accounts.viewer`,
  назначаемая на **платёжный аккаунт** (center.yandex.cloud/billing/accounts →
  «Управление доступом»), а НЕ роль в IAM-каталоге (`billing.viewer` в новом
  интерфейсе консоли отсутствует). Токен — из авторизованного ключа сервис-
  аккаунта (JWT PS256, `iss=<SA_ID>`): IAM-токен живёт **≤12 часов**, поэтому
  статический токен в `.env` истекает — после истечения джоба получает warn
  («нет данных») и алерты не шлются. Нужна периодическая перегенерация токена
  (или вынос в функцию/секрет-хранилище с автообновлением).
- **Квота тенанта.** `tenant_settings.max_storage_bytes` (миграция 012,
  дефолт 1 ГиБ, `0` = безлиммит). `POST /tenant/files/upload` проверяет квоту
  (строка настроек `FOR UPDATE`): превышение → 422 `STORAGE_QUOTA_EXCEEDED`
  `{usedBytes, maxBytes, attemptedBytes}`, загруженный объект удаляется.
  Пересечение 90% (снизу вверх) → outbox `storage.quota_warning` →
  telegram-предупреждение владельцам тенанта (идемпотентно по eventId).
  Квота read-only в API (PATCH `/tenant/settings` её не принимает).

### Миграция legacy-файлов (`npm run migrate:files`)

Разовый скрипт `scripts/migrate-files.ts` (идемпотентен, повторный запуск безопасен):

- `STORAGE_PROVIDER=local`: фото меню с диска `UPLOAD_DIR/<tenantId>/*` регистрируются
  в реестр `files` (category `menu`, ключ = фактический путь `<tenantId>/<filename>`,
  url = публичный URL провайдера — совпадает с прежним). Файлы НЕ перемещаются,
  `products.image_url` НЕ переписывается — старые ссылки продолжают работать.
- `STORAGE_PROVIDER=yandex_cloud`: копии фото меню загружаются в бакет под ключ
  `tenant-<tenantId>/menu/<filename>`, реестр получает облачный URL, `products.image_url`
  ПЕРЕПИСЫВАЕТСЯ на облачный URL. Аватары (`UPLOAD_DIR/avatars/*`) зеркалируются
  с теми же ключами `avatars/<userId>.<ext>` (совпадают с AvatarUploadService),
  `public.users.avatar_url` переписывается на облачный URL. В реестр `files`
  аватары НЕ попадают (стабильный слот — см. docs/security.md).
- Валидация: только jpeg/png/webp по расширению (прочее пропускается);
  contentType определяется расширением.

Порядок переключения на облако: 1) бакет+ключи в `.env`, `STORAGE_PROVIDER=yandex_cloud`;
2) `npm run migrate:files`; 3) статика `/uploads` монтируется ТОЛЬКО при
`STORAGE_PROVIDER=local` (main.ts) — в cloud-режиме локальная раздача отключена,
файлы отдаёт бакет. (Выполнено 2026-12-23: бакет+ключи, миграция, проверка
публичных URL и загрузка/удаление через UI end-to-end.)

## Наблюдаемость

- Логи: pino + pino-http (JSON), уровень — `LOG_LEVEL`.
- Health: `/health/live`, `/health/ready` (postgres+redis), без авторизации и вне `/api`.
  **S15 (операционное решение):** `/health/ready` публичен и раскрывает доступность
  postgres/redis (ok/fail) — приемлемо для LB-проб (данные не утекают); при
  нежелании внешней доступности ограничьте `/health` реверс-прокси (allowed только
  IP проб).
- Метрики: `METRICS_ENABLED=true` → prom-client (`/metrics`).

## Node

Требуется **Node ≥ 24** (scrypt maxmem, stability). `.nvmrc`/`engines` — в package.json.