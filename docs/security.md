# Безопасность

## Пароли — scrypt (node:crypto)

`src/common/security/password.ts`. Параметры: **N=32768, r=8, p=1**, соль 16 байт, keylen 64.
`maxmem: 64 MiB` — дефолтный лимит Node (32 MiB = 128·N·r) не хватает, без него scrypt падает.

Формат хеша в БД: `scrypt$32768$8$1$<saltHex>$<hashHex>`.
Сверка — `timingSafeEqual` (константное время), пароль нормализуется в NFKC.
**bcrypt/argon2 запрещены** (нативные модули с компиляцией) — только `node:crypto`.

## JWT и refresh-семьи

- Access: JWT (HS256, `JWT_ACCESS_SECRET`), TTL 15 мин. Payload: `sub`, `role`, `tenantId`.
- Refresh: **opaque** токен = `randomBytes`, в БД хранится только sha256-хэш + `familyId`.
- Ротация: каждый `POST /auth/refresh` отзывает старый и выдаёт новый в той же семье.
- **Reuse detection:** использование уже отозванного refresh → `401 TOKEN_REUSED` +
  отзыв всей семьи (украденный токен аннулирует легитимную сессию атакующего сценария).
- `POST /auth/logout` — отзыв refresh-токена.

## Тенант-изоляция (см. multi-tenancy.md)

- Имя схемы только из БД + regex-проверка перед интерполяцией в `search_path`.
- `SET LOCAL` внутри транзакции — настройка не «протекает» между запросами пула.
- Membership-guard: пользователь не может оперировать чужим тенантом → `403 FORBIDDEN`.
- E2E доказывает изоляцию (9 тестов).

## HTTP-слой

- **helmet** — стандартные заголовки безопасности.
- **CORS**: whitelist по домену платформы + суффиксу тенантов + `CORS_EXTRA_ORIGINS`; credentials.
- **Throttler** (`@nestjs/throttler`, Redis storage): глобальный лимит; `429 RATE_LIMITED`.
- **Timeout-interceptor**: запросы с жёстким дедлайном → `504 TIMEOUT`.
- **Idempotency-Key** на критичных POST (заказы) — защита от двойных списаний/дублей.
- rawBody сохраняется для верификации HMAC вебхуков (подпись по байтам, не по ресериализованному JSON).

## Аудит

`AuditInterceptor` логирует mутации (метод, путь, роль, tenantId, requestId, длительность)
в pino — без тел запросов ( Пароли/PII не логируются).

## Секреты

- Всё через env; `.env` в `.gitignore`; `.env.example` — единственный источник правды о наборе переменных.
- `JWT_ACCESS_SECRET`, `PAYMENTS_WEBHOOK_SECRET`, VAPID-ключи генерируются локально
  (`npx web-push generate-vapid-keys`), в репозиторий не попадают.

## Запрещённое (по ТЗ)

bcrypt/argon2/sharp (нативные), Prisma/TypeORM/mongoose (чужой ORM), платные сервисы,
float-деньги. Arch-тест блокирует появление запрещённых зависимостей в package.json.