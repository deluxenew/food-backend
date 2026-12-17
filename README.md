# shawarma-platform-api

Мульти-тенантный SaaS-backend для платформы шаурма-точек: меню, заказы, очереди, доставка,
платежи, реклама, уведомления и realtime. NestJS 11 + Drizzle + PostgreSQL (schema-per-tenant)
+ BullMQ + Redis + socket.io.

## Стек

- **Node ≥ 24**, TypeScript strict, ESLint flat + Prettier
- NestJS 11 (module monolith), zod v4 — единственный источник DTO
- drizzle-orm + pg, собственный SQL-migration runner
- ioredis + bullmq + @socket.io/redis-adapter, @nestjs/jwt
- pino + pino-http, helmet, @nestjs/throttler (Redis storage)
- web-push, nodemailer, @turf/boolean-point-in-polygon + собственный haversine
- Деньги: целые копейки в БД (`bigint`), строки `"250.00"` в API
- Пароли: scrypt из `node:crypto` (без bcrypt/argon2)

## Быстрый старт

```bash
docker compose up -d postgres redis     # инфраструктура
copy .env.example .env                  # Windows (Linux/macOS: cp)
npm install
npm run db:migrate                      # public + tenant-схемы
npm run db:seed                         # демо-данные (идемпотентно)
npm run start:dev                       # API на http://localhost:4000
```

Проверка:

```bash
curl http://localhost:4000/health/ready          # {"status":"ok",...}
# Swagger: http://localhost:4000/api/docs
# Витрина демо-тенанта:
curl -H "X-Tenant-Slug: demo-shaurma" http://localhost:4000/api/v1/menu
```

Воркер джоб (отдельный процесс): `npm run start:worker` (или `npm run worker:dev`; в docker compose — сервис `worker`).

## Демо-данные (после `db:seed`)

| Тенант | План |
|---|---|
| `demo-shaurma` | BUSINESS |
| `costroma-grill` | PREMIUM |

Пользователи (пароль у всех `ChangeMe123!`):

| Email | Роль |
|---|---|
| admin@platform.local | SUPER_ADMIN (платформа) |
| owner@demo.local | TENANT_OWNER demo-shaurma |
| staff@demo.local | STAFF demo-shaurma |
| courier@demo.local | COURIER demo-shaurma |

Плюс 12+ товаров, 15 заказов, глобальная рекламная кампания «My Home 3D», все шаблоны уведомлений.

## Ключевые команды

| Команда | Что делает |
|---|---|
| `npm run db:migrate` | миграции public + всех tenant-схем |
| `npm run db:seed` | идемпотентный демо-сид |
| `npm run tenant:create -- <slug>` | новый тенант (проект схемы) |
| `npm run start:dev` / `start` | API (dev / prod) |
| `npm run start:worker` / `worker:dev` | BullMQ-воркер (prod / watch) |
| `npm run mock:pay -- <id> [status]` | подтвердить mock-платёж |
| `npm run test` | unit-тесты (чистые функции) |
| `npm run test:arch` | границы модулей |
| `npm run test:e2e` | e2e: реальный Nest + PG + Redis |
| `npm run lint` / `typecheck` / `build` | проверки и сборка |

## Документация (`docs/`)

| Файл | О чём |
|---|---|
| [api-contract.md](docs/api-contract.md) | **все маршруты**, конверты, коды ошибок, роли, фичи планов |
| [architecture.md](docs/architecture.md) | модульный монолит, слои, guard/interceptor-цепочки, тесты |
| [multi-tenancy.md](docs/multi-tenancy.md) | schema-per-tenant, резолв, withTenantTx, миграции |
| [realtime.md](docs/realtime.md) | namespaces, heartbeat, sync:resume, Redis-адаптер |
| [payments.md](docs/payments.md) | провайдер-интерфейс, mock, вебхуки с HMAC, заглушки |
| [jobs-outbox.md](docs/jobs-outbox.md) | transactional outbox, BullMQ-очереди, каналы уведомлений |
| [deployment.md](docs/deployment.md) | docker compose, env, миграции, наблюдаемость |
| [security.md](docs/security.md) | scrypt, JWT/refresh-семьи, throttler, аудит, запреты |

## Структура

```
src/
  common/      ошибки, конверты, guards, interceptors, pipes, middleware, money, geo, security
  config/      zod-схема env
  database/    drizzle-схемы (public/tenant), SQL-миграции, runner, with-tenant-tx, seed
  modules/     auth, tenants, menu, orders, payments, queue, delivery, notifications,
               ads, analytics, realtime, outbox
  jobs/        очереди + процессоры (worker.ts — отдельный процесс)
  main.ts      bootstrap API
  worker.ts    bootstrap воркера
test/
  unit / arch / e2e
docs/          документация (см. выше)
```

## Примечания

- SMS и реальные платёжные адаптеры (YooKassa/CloudPayments) — осознанные заглушки (явный 502),
  OTP не реализован: это единственные разрешённые «не-доделанные» места.
- Admin-CRUD меню возвращает сырые копейки числом (`priceKopecks`) — осознанное отклонение
  от «везде строки» ради точности редактирования (см. api-contract.md).
- Иконки меню (A2): у категорий и товаров поле `icon` (`set:name` ≤64, iconify) в публичном
  `/menu` и в сырых admin-строках; seed идемпотентно раздаёт демо-иконки `fluent-emoji:*`
  (заполняет только пустые `icon`). Frontend рендерит их из offline-подмножества
  (`npm run icons:subset`), запросов к api.iconify.design нет.
- Профиль (B1/B2): `PATCH /auth/me` — белый список name/email/phone, гейт `currentPassword`
  при смене email/phone у аккаунта С паролем (401), глобальная уникальность (409
  `details.field`), пустое тело 422, throttle 10/мин; для CUSTOMER карточка `customers`
  синхронизируется в той же транзакции. `UserResponse` несёт `hasPassword`/`phone`
  (login/register/me/patch).
- Аватар (O1): `POST /auth/avatar` (любая роль) — multipart `file`, валидация как у фото
  меню (jpeg/png/webp ≤5 МБ, magic bytes), хранение `/uploads/avatars/<userId>.<ext>`
  (статика вне `/api`, CORP), `avatarUrl` во всех auth-ответах, аудит `avatar.updated`.