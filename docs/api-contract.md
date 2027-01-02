# API-контракт shawarma-platform-api

Полная карта публичных и приватных маршрутов, конверты, коды ошибок и правила доступа.

## Общие правила

- **Базовый префикс:** `/api`, версионирование в URI: `/api/v1/...`. Запросы без версии (`/api/menu`) → `404`.
- **Swagger UI:** `GET /api/docs` (JSON: `/api/docs-json`). **S11**: в production
  по умолчанию ВЫКЛЮЧЕН (`SWAGGER_ENABLED`; dev/test — включён; явный `true` — opt-in).
- **Health (вне `/api`, без версионирования):**
  - `GET /health/live` — процесс жив;
  - `GET /health/ready` — Postgres + Redis доступны.

### Конверт успеха

```json
{ "data": { "...": "..." }, "meta": { "page": 1, "pageSize": 20, "total": 57 } }
```

`meta` присутствует только там, где есть пагинация; иначе — только `data`.

### Конверт ошибки

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Человекочитаемое сообщение",
    "details": { "issues": [] },
    "requestId": "uuid запроса"
  }
}
```

### Resolución тенанта (обязательна для tenant-роутов)

Порядок: **поддомен** (`{slug}.TENANT_DOMAIN_SUFFIX`) → заголовок `X-Tenant-Slug` → `?tenant=slug` (**только в development**).
Нет тенанта → `404 TENANT_NOT_FOUND`. Тенант `SUSPENDED` → `403 TENANT_SUSPENDED`.

Исключение: вебхуки `POST /api/v1/payments/webhooks/:provider` — тенант определяется по `providerPaymentId`, заголовки не нужны.

### Авторизация

- `Authorization: Bearer <accessToken>` — JWT, TTL 15 мин (`JWT_ACCESS_TTL`, строка-duration
  `'15m'`; формат `'N'` или `'N'+s/m/h/d`). **S9**: верификация жёсткая — только HS256 +
  `issuer`/`audience` сверяются; токены без iss/aud (старый формат) → `401 UNAUTHORIZED`
  после деплоя (нужен перелогин).
- **T14.8 — TTL-контракт**: ответы выдачи токенов (`POST /auth/login`,
  `/auth/register`, `/auth/customer-register`, `/auth/otp-verify`, `/auth/refresh`)
  аддитивно содержат `data.expiresIn` — срок жизни access-токена **в секундах**
  (дефолт `900`). Клиенты строят `expiresAt` по нему; если поля нет (старый бэк) —
  фолбэк на собственную константу, равную дефолту backend (15 мин / 900 с).
- Refresh — opaque-токен (sha256-хэш в БД), ротация семьи. Ротация **атомарная**
  (claim-ом `UPDATE ... WHERE revokedAt IS NULL RETURNING`), исходы повторного запроса:
  - токен уже заменён конкурентом (race-проигравший) → `401 TOKEN_INVALID`, семья НЕ гасится
    (достаточно одного тихого ретрая);
  - токен погашен и не заменён (reuse/украденный) → `401 TOKEN_REUSED` + отзыв всей семьи;
  - неактивный/истёкший/отсутствующий → `401 TOKEN_INVALID`.
- **S3: refresh-токен — только httpOnly-cookie `refresh_token`.** Все эндпоинты выдачи пары
  (login/register/customer-register/otp-verify/refresh) ставят cookie
  (`HttpOnly; SameSite=Lax; Path=/; Secure в production; MaxAge=REFRESH_TTL_DAYS`)
  и НЕ возвращают refreshToken в JSON-теле (иначе XSS вычитывает его из ответа).
  `POST /auth/refresh` и `POST /auth/logout` читают токен из cookie; тело
  `{refreshToken}` — легаси-фолбэк для не-браузерных клиентов (опционально, тело может
  отсутствовать). **S3-CSRF:** на оба эндпоинта обязателен заголовок
  `X-Requested-With`; если прислан `Origin` — он должен быть в CORS-whitelist
  (иначе 403 FORBIDDEN). Logout идемпотентен: cookie гасится всегда, без токена — no-op.
- `POST /auth/logout` — отзыв refresh-семьи (cookie или легаси-тело).
- Гость: **OTP-вход (R1.2b)** — `POST /auth/otp-request` (код 6 цифр в Telegram привязанному
  аккаунту, иначе на email; TTL 5 мин, ≤5 попыток, ≤3 запроса/мин на identifier) →
  `POST /auth/otp-verify` → access+refresh для роли `CUSTOMER`. Тенант — slug из тела
  или `?tenant=`. **S1:** `email` в обоих запросах работает только для нового гостя;
  у существующего аккаунта канал кода и email берётся исключительно из аккаунта
  (подсказка запроса игнорируется — защита от угона passwordless-аккаунта). Парольный
  аккаунт после кода → `401` (вход с паролем); существующий
  гость → токены; новый телефон/email → создание CUSTOMER + карточка (append-only, A2).
  Неверный код → `401`; истёк/использован → `422`; лимит попыток → `429`.
  **S13:** сверх пер-кодовых лимитов — агрегированный счётчик неудачных
  проверок на identifier: 15/час → `429` (гейт до чтения кода; новый код не
  сбрасывает; успех — сбрасывает).
  Легаси `POST /auth/customer-entry` (вход по одному знанию телефона) → **`410 GONE`**.
  Выдача JWT по одному знанию телефона — захват чужого аккаунта; enumeration не ухудшается
  (`customer-register` на занятый телефон уже даёт 409).
  Карточка клиента (`customers`) — append-only по имени/email: при повторной записи
  заполняются только пустые поля, существующие не затираются (A2).
- Гостевой просмотр заказа: `GET /orders/:id?token=<customerAccessToken>` (токен возвращается при создании заказа).

### Роли

`SUPER_ADMIN` (платформа) · `TENANT_OWNER` · `MANAGER` · `STAFF` · `COURIER` · `CUSTOMER` (гость/клиент).

### Идемпотентность

Заголовок `Idempotency-Key` (≤128 символов, uuid) обязателен для `POST /orders`; опционален для `POST /payments`.
Ключ связывается с хэшем тела запроса; ответ сохраняется после успешной обработки:

| Сценарий | Ответ |
|---|---|
| Первый запрос | 201, ответ сохраняется (`responseStatus`+`responseBody`) |
| Повтор: тот же ключ + то же тело | replay сохранённого ответа (тот же статус и тело; хендлер не выполняется) |
| Повтор: тот же ключ + другое тело | `409 IDEMPOTENCY_CONFLICT` |
| Параллельный дубль (первый в процессе, `responseStatus IS NULL`) | `409 CONFLICT` «уже обрабатывается» |
| Ошибка хендлера (нелинейный 4xx/5xx) | ключ освобождается: ретрай повторяет исходную ошибку |

TTL ключей — 24 ч; брошенный «в процессе» запрос освобождается ночной cleanup-джобой.

**S14/T03:** compositeKey включает скоуп вызывающего — `u:<userId>` из
проверенного JWT (стабилен между ротациями access-токена: ретрай после
silent refresh получает сохранённый ответ, а не дубль); sha256 заголовка
`Authorization` (16 hex — сам токен не храним) — фолбэк для
нерезолвимого/просроченного токена; общий скоуп `anon` для
неавторизованных. Чужой replay чужого ответа и зондирование занятости
ключей между вызывающими закрыты; легитимный replay (тот же вызывающий +
ключ + тело) работает как раньше. **Деплой-артефакт:** строки старого
формата ключей (до S14 — без скоупа; до T03 — скоуп sha256 токена) после
деплоя недостижимы — in-flight ретрай, пересекающий границу деплоя, может
создать дубль заказа (редко; TTL ключей 24 ч).

### Деньги

В БД — целые копейки (`bigint`); в API — строки: `"250.00"`. Ни float, ни копеек-числом.

### План-фичи (гейт `PLAN_FEATURE_REQUIRED → 402`)

| Фича | Минимальный план |
|---|---|
| `menu` | FREE |
| `queue` | BASIC |
| `delivery` | BUSINESS |
| `ads` | BUSINESS |
| `analytics_extended` | PREMIUM |

### Коды ошибок → HTTP

| Код | HTTP | | Код | HTTP |
|---|---|---|---|---|
| `TENANT_NOT_FOUND` | 404 | | `TOKEN_REUSED` / `TOKEN_INVALID` | 401 |
| `TENANT_SUSPENDED` | 403 | | `RATE_LIMITED` | 429 |
| `VALIDATION_ERROR` | 422 | | `WEBHOOK_INVALID_SIGNATURE` | 400 |
| `UNAUTHORIZED` | 401 | | `PAYMENT_PROVIDER_ERROR` | 502 |
| `FORBIDDEN` | 403 | | `FILE_TOO_LARGE` | 413 |
| `NOT_FOUND` | 404 | | `FILE_TYPE_INVALID` | 415 |
| `CONFLICT` / `IDEMPOTENCY_CONFLICT` | 409 | | `TIMEOUT` | 504 |
| `ORDER_INVALID_TRANSITION` / `ORDER_VERSION_CONFLICT` | 409 | | `INTERNAL` | 500 |
| `ORDER_NOT_AVAILABLE` / `DELIVERY_OUT_OF_ZONE` | 422 | | `PLAN_FEATURE_REQUIRED` | 402 |

### Rate limiting

`@nestjs/throttler` с Redis-хранилищем. Лимиты — в `src/config/configuration.ts` (`RATE_LIMIT_*`). Превышение → `429 RATE_LIMITED`, заголовки `X-RateLimit-*`.

---

## Маршруты (все под `/api/v1`)

### Auth — `/auth`

| Метод | Путь | Доступ | Назначение |
|---|---|---|---|
| POST | `/auth/login` | public | email/phone+пароль (+ опциональное `expectedRole` из enum `public.users.role`) → `{accessToken, expiresIn, user}` (**T14.8**: `expiresIn` — секунды жизни access-токена, дефолт 900); refresh — httpOnly-cookie `refresh_token` (**S3**). При `expectedRole` != `user.role` после проверки пароля → `403 FORBIDDEN` без выдачи токенов; без поля — легаси-вход. **S5 (brute-force)**: 5 неудач на identifier → lock 15 мин → `429 RATE_LIMITED` (даже с верным паролем); IP-лимит 10/мин на роуте; неизвестный аккаунт — dummy-scrypt (время ответа уравнено), ответ везде `401` |
| POST | `/auth/register` | public | регистрация staff-пользователя тенанта (refresh — cookie, **S3**). **S6 (DoS)**: IP-лимит 3/час на роуте (4-я → `429 RATE_LIMITED`); сбой провижининга компенсируется удалением сироты tenant+user+schema |
| POST | `/auth/refresh` | public | refresh по cookie (тело `{refreshToken}` — легаси-фолбэк) → `{accessToken, expiresIn}` (**T14.8**) + новая cookie (ротация семьи; исходы — см. «Авторизация»). **S3-CSRF:** обязателен заголовок `X-Requested-With`; присланный `Origin` должен быть в CORS-whitelist, иначе 403 |
| POST | `/auth/logout` | public | отзыв refresh-семьи по cookie (тело — легаси); cookie гасится, ответ — **201 с пустым телом**. **S3-CSRF:** те же требования (заголовок + Origin), иначе 403 |
| GET | `/auth/me` | auth | текущий пользователь |
| PATCH | `/auth/me` | auth (любая роль, включая CUSTOMER) | обновить свой профиль (B1); для CUSTOMER карточка `customers` синхронизируется в той же транзакции (B2) → **200** `{data:{user}}`; правила — см. «Профиль» ниже |
| POST | `/auth/avatar` | auth (любая роль, включая CUSTOMER) | загрузить свой аватар (O1): multipart-поле `file` (jpeg/png/webp ≤5 МБ, magic bytes — та же валидация, что у фото меню) → **201** `{data:{user}}` с обновлённым `avatarUrl`; правила — см. «Аватар» ниже |
| POST | `/auth/customer-entry` | public | **deprecated (R1.2b): `410 GONE`** — вход по знанию телефона закрыт; используйте OTP |
| POST | `/auth/otp-request` | public | запрос OTP-кода входа: `{identifier, tenant?, email?}` → `201 {channel, expiresAt}` (код — только в mock/dev ответе); ≤3/мин на identifier. **S1:** `email` учитывается только если аккаунт по identifier НЕ найден (новый гость); у существующего аккаунта код уходит на его каналы (Telegram/его email), нет каналов → 422 |
| POST | `/auth/otp-verify` | public | проверка кода: `{identifier, code, tenant?, name?, email?}` → токены CUSTOMER (refresh — cookie, **S3**); неверный → 401, истёк/использован → 422, лимит → 429. **S1:** `email` — подсказка identity только для нового гостя; у существующего аккаунта email берётся из аккаунта. **S13 (anti-brute-force):** агрегированный лимит на identifier — 15 неудачных проверок за час → `429 RATE_LIMITED` (гейт до чтения кода; новый код не сбрасывает счётчик; успешная проверка сбрасывает) |
| POST | `/auth/customer-register` | public | клиент витрины паролем: email+телефон+пароль (+`?tenant=slug`) → токены CUSTOMER (refresh — cookie, **S3**). **S12**: IP-лимит 5/мин на роуте (6-я → `429 RATE_LIMITED`) |
| POST | `/auth/password-request` | public | `{identifier}` (email или телефон) → **201** нейтральное сообщение; письмо на почту аккаунта. **S4:** неизвестный identifier / аккаунт без почты — тихий no-op с ТЕМ ЖЕ ответом (нет перечисления аккаунтов), email в ответе не раскрывается |
| POST | `/auth/password-reset` | public | `{token, password}` → сброс пароля по токену из письма. **S4:** consume атомарный (claim) — конкурентный сброс одного токена: ровно один 201, второй 401 TOKEN_INVALID |
| POST | `/auth/password-change` | auth (парольный аккаунт, любая роль) | `{currentPassword, newPassword}` (min 8) → **201** `{data:{user}}`; смена пароля, чужие refresh-семьи гасятся |
| POST | `/auth/password-set` | auth (только passwordless-гость) | `{newPassword}` (min 8) → **201** `{data:{user}}`; апгрейд до парольного аккаунта (`hasPassword=true`) |

Все POST-маршруты отвечают **201** (дефолт Nest) — включая logout (пустое тело) и refresh. `PATCH /auth/me` — **200**.

**S12 — нормализация email**: во всех auth/tenant-DTO email проходит `trim().toLowerCase()`
(`common/dto/email.ts`); email-идентификаторы (password-request, otp-request/verify) — тоже.
Поиск по email регистронезависим (`UsersRepository.findByEmail` через `lower()`), уникальность
гарантирована partial unique index по `lower(email)` (миграция 007). Занятость в любом регистре →
`409 CONFLICT` (сообщения не изменились).

### Профиль — `PATCH /auth/me` (B1)

Тело (`profileUpdateSchema`, unknown-поля strip'ятся):

| Поле | Формат | Примечание |
|---|---|---|
| `name` | строка 1–200 | меняется без пароля (у всех ролей) |
| `email` | email ≤200 (trim) | смена требует `currentPassword` для аккаунта С паролем |
| `phone` | `^\+?[0-9]{10,15}$` (нормализация: пробелы/скобки/дефисы убраны) | как `email` |
| `currentPassword` | строка 1–200 | только как гейт; не сохраняется как поле профиля |

Правила:

- **Белый список**: принимаются только `name`/`email`/`phone`; `role`/`tenantId`/`passwordHash`/`isActive` не принимаются вовсе (strip на входе + payload собирается именованными полями).
- **Минимум одно поле** из name/email/phone; пустое тело (или только `currentPassword`) → `422 VALIDATION_ERROR` («Нечего обновлять»).
- **Уникальность email/phone глобальна** (public.users): значение занято другим аккаунтом → `409 CONFLICT`, `error.details.field = 'email' | 'phone'`.
- **Гейт пароля**: у аккаунта С паролем (`hasPassword = true`) смена email/phone требует верный `currentPassword`; отсутствует/неверный → `401 UNAUTHORIZED`. Passwordless-гость меняет поля без пароля; смена только name — без пароля у всех. «Смена» = поле передано и значение отличается от текущего.
- Ответ: `200 {data:{user}}` — UserResponse c `hasPassword: boolean` (хеш не отдаётся) и `avatarUrl: string | null` (O1, см. ниже).
- Throttle: **10 запросов/мин** на IP (строже глобального 300/мин).
- Аудит: событие `profile.updated` в `public.audit_logs` (before/after — только name/email/phone, без хеша/пароля).
- **Карточка клиента (B2)**: для `role = CUSTOMER` карточка `customers` (тенантовая схема) синхронизируется **в той же транзакции**, что и `public.users` (атомарность):
  - карточка ищется по `(tenantId, СТАРЫЙ телефон)`;
  - нет карточки (легаси) → создаётся с нулевыми счётчиками;
  - есть → переносится на новый `phone` + перезаписываются `name`/`email`; счётчики истории (`ordersCount`/`totalSpentKopecks`/`lastOrderAt`/`addresses`) НЕ трогаются;
  - до мутаций: новый `phone` уже занят карточкой в тенанте → `409 CONFLICT`, `details.field = 'phone'`, ничего не меняется (rollback);
  - это **единственный легальный путь перезаписи полей карточки** — заказный поток (otp-verify/customer-register) остаётся append-only (A2);
  - не-CUSTOMER ролей карточку не касается.

### Аватар — `POST /auth/avatar` (O1)

Multipart-загрузка собственного аватара — **любая роль**, включая CUSTOMER.

- Тело: multipart-поле `file`. Валидация та же, что у фото меню
  (`POST /admin/menu/uploads`): **JPEG/PNG/WebP ≤5 МБ**, magic bytes должны
  соответствовать заявленному mimetype. Нет файла → `422 VALIDATION_ERROR`;
  >5 МБ → `413 FILE_TOO_LARGE`; иной тип/magic-bytes → `415 FILE_TYPE_INVALID`.
- Хранение (фаза 3 — через `StorageProvider`): local-провайдер — `UPLOAD_DIR/avatars/<userId>.<ext>`
  (`yandex_cloud` — объект `avatars/<userId>.<ext>` в бакете, публичный URL `<endpoint>/<bucket>/…`);
  имя фиксировано на пользователя; повторная загрузка перезаписывает слот, файл СТАРОГО
  расширения удаляется (best-effort). Тенантового префикса и строки в реестре `files` НЕТ:
  аватар — контент public-пользователя (SUPER_ADMIN вообще без tenantId). Статика local-провайдера
  отдаётся ВНЕ `/api`-префикса по пути `/uploads/...` с заголовком `Cross-Origin-Resource-Policy: cross-origin`.
- Ответ: `201 {data:{user}}` — UserResponse с обновлённым
  `avatarUrl: string | null` (URL вида `/uploads/avatars/<userId>.<ext>`;
  до загрузки — `null`; фронтенд рисует fallback по инициалам).
  `avatarUrl` присутствует во всех auth-ответах (login/register/me/patch/avatar).
- Throttle: **10 запросов/мин** на IP (как у `PATCH /auth/me`).
- Аудит: событие `avatar.updated` в `public.audit_logs` (before/after — только `avatarUrl`).

### Пароли — `POST /auth/password-change` и `/auth/password-set` (O2)

Оба маршрута требуют авторизацию (любая роль, включая CUSTOMER) и работают только с СОБСТВЕННЫМ аккаунтом.

| Маршрут | Тело | Условие | Ответ |
|---|---|---|---|
| `POST /auth/password-change` | `{ currentPassword, newPassword }` | только `passwordHash != null` (парольный аккаунт) | `201 {data:{user}}` (`hasPassword=true`) |
| `POST /auth/password-set` | `{ newPassword }` | только `passwordHash == null` (passwordless-гость) | `201 {data:{user}}` (`hasPassword` false → true) |

Правила:

- `newPassword`: строка 8–200 символов (как при регистрации/сбросе); короче → `422 VALIDATION_ERROR`. `currentPassword`: nonempty string, сверяется scrypt-verify; неверный → `401 UNAUTHORIZED`.
- Неподходящий тип аккаунта → `422 VALIDATION_ERROR` (гость на change: «установите пароль через /auth/password-set»; парольный на set: «используйте /auth/password-change»).
- Новый хеш — тот же scrypt (`node:crypto`), что и при регистрации; открытый пароль не попадает ни в ответ, ни в аудит, ни в хеш-поле ответа.
- **Сессии**: после успеха `TokensService.revokeOtherFamilies(userId, familyId)` гасит все активные refresh-семьи пользователя, КРОМЕ текущей (familyId из claim access-JWT). Текущая сессия продолжает работать; остальные устройства должны войти заново. Access-токены старого образца без claim `familyId` → безопасный фолбэк (гасим все сессии).
- `hasPassword` в UserResponse обновляется (set: false → true); фронтенд дополнительно вызывает `GET /auth/me` (`refreshUser`) после успеха.
- Ответы обоих маршрутов несут свежий `accessToken` (переподписан с новым хешем — `emailVerified=true` сразу после set, без ожидания refresh-ротации); фронтенд обязан сохранить его в сессию.
- Ручная смена/установка пароля гасит все ранее выпущенные токены сброса пароля пользователя (старая ссылка из письма больше не работает).
- Throttle: **10 запросов/мин** на IP на каждый из маршрутов.
- Аудит: `password.changed` / `password.set` в `public.audit_logs`; before/after содержат только `hasPassword` (без хеша/пароля).

### Клиентские данные — `/client` (R1.4b, роль CUSTOMER)

Избранное и адреса привязаны к своей карточке `customers` (по email/телефону
пользователя); чужие карточки недоступны, тенант — из `X-Tenant-Slug`.

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/client/favorites` | список `{productId, name, slug, imageUrl, basePrice, createdAt}` |
| POST | `/client/favorites` | `{productId}` — товар должен быть живым (иначе 422); дубль идемпотентен (`added:false`) |
| DELETE | `/client/favorites/:productId` | удаление; неизвестный → 404 |
| GET | `/client/addresses` | адреса карточки (`{id,label,text,lat?,lon?}`) |
| POST | `/client/addresses` | добавить (id генерирует сервер; лимит 10 → 422) |
| PATCH | `/client/addresses/:id` | изменить; неизвестный → 404 |
| DELETE | `/client/addresses/:id` | удалить; неизвестный → 404 |

Не-CUSTOMER → 403; пользователь без карточки → 404. tenant-миграция
`005_customer_favorites.sql` создаёт таблицу с UNIQUE(customer_id, product_id).

### Лояльность — `/client/loyalty` (R2.1a, роль CUSTOMER)

Баллы «1 балл = 1 ₽» (100 копеек = 1 балл). Настройки тенанта в
`tenant_settings.loyalty_settings` = `{enabled, earnPercent, maxRedeemPercent}`
(дефолты: включено, начисление 5%, списание до 50% суммы заказа; миграция
`009_loyalty.sql`).

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/client/loyalty` | `{balance, settings, history}` — история ≤50 операций `{id, type, points, balanceAfter, orderId, comment, createdAt}` (points > 0 — начисление, < 0 — списание/корректировка) |

Начисление — из outbox-события `order.status_changed` с `to: COMPLETED`:
идемпотентно (частичный `UNIQUE(order_id, type) WHERE type='EARN'` + `FOR UPDATE`
строки счёта); гость без карточки клиента пропускается. Списание (R2.1b, checkout):
1 балл = 100 копеек, потолок — `maxRedeemPercent` от суммы заказа и баланс.
Не-CUSTOMER → 403; без карточки → 404.

### Меню

| Метод | Путь | Доступ | Назначение |
|---|---|---|---|
| GET | `/menu` | public | витрина: категории+товары+модификаторы, цены строкой; у категорий и товаров поле `icon: string \| null` |

> **`icon`** (задача A2): строка формата `set:name` (iconify, например
> `fluent-emoji:burrito`) — строчные буквы/цифры/дефисы внутри каждой части, длина ≤ 64.
> В публичном меню и в сырых строках админ-меню — `string | null`.
> Semantics в create/patch: **поле отсутствует — не менять; `null` — очистить; строка — установить**;
> невалидный формат → `422 VALIDATION_ERROR`.

### Админ-меню — `/admin/menu` (TENANT_OWNER, MANAGER)

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/admin/menu/categories` | список категорий (без удалённых); сырые строки содержат `icon: string \| null` |
| POST | `/admin/menu/categories` | создать категорию; дубль slug → `409 CONFLICT` `{slug}`; `icon` — `set:name` ≤64, `null`/отсутствует допустимы |
| PATCH | `/admin/menu/categories/:id` | обновить категорию; дубль slug → `409 CONFLICT` `{slug}`; `icon`: отсутствует — не менять, `null` — очистить |
| DELETE | `/admin/menu/categories/:id` | soft-delete; есть живые товары → `409 CONFLICT` `{productsCount}`; иначе `200 {data:{id,deleted:true}}` |
| GET | `/admin/menu/products` | список товаров (без удалённых) |
| GET | `/admin/menu/products/:id` | сырая строка товара + `modifiers[]` с `options[]` (копейки числом); чужой/удалённый → 404 |
| POST | `/admin/menu/products` | создать товар; категория должна быть живая (иначе 422); `oldPriceKopecks ≤ priceKopecks` → 422; дубль slug → `409 CONFLICT` `{slug}`; `icon` — `set:name` ≤64, `null`/отсутствует допустимы; `imageId` (uuid) — URL живого файла реестра (`/tenant/files`), резолвится в `imageUrl` в той же транзакции, приоритетнее `imageUrl` (нет/чужой/удалён → `422 VALIDATION_ERROR` `{imageId}`) |
| PATCH | `/admin/menu/products/:id` | обновить товар (oldPrice проверяется по эффективным значениям); `icon`: отсутствует — не менять, `null` — очистить; `imageId`: отсутствует — не менять, `null` — очистить картинку, uuid — URL живого файла (нет/чужой/удалён → `422` `{imageId}`) |
| DELETE | `/admin/menu/products/:id` | soft-delete (`deletedAt`); история заказов не трогается; `200 {data:{id,deleted:true}}` |
| PUT | `/admin/menu/products/:id/availability` | вкл/выкл доступность |
| POST | `/admin/menu/products/:id/modifiers` | добавить модификатор товару → **агрегат** `{...modifier, options: []}` |
| PATCH | `/admin/menu/modifiers/:id` | обновить модификатор (имя/обязательность/maxSelect/сортировка) → агрегат `{...modifier, options: [...]}`; `maxSelect` ниже числа дефолтных опций → `422 VALIDATION_ERROR` `{modifierId, maxSelect, defaults}` |
| DELETE | `/admin/menu/modifiers/:id` | hard-delete; опции уходят CASCADE; снапшоты `order_items` живут; `{data:{id,deleted:true}}` |
| POST | `/admin/menu/modifiers/:id/options` | создать опцию; дефолтных больше `maxSelect` → 422; ответ — агрегат `{...modifier, options: [...]}` (включая новую) |
| PATCH | `/admin/menu/modifiers/:modifierId/options/:optionId` | обновить опцию (цепочка владения option→modifier→tenant; чужая → 404; лимит дефолтов → 422); ответ — агрегат `{...modifier, options: [...]}` |
| DELETE | `/admin/menu/modifiers/:modifierId/options/:optionId` | удалить опцию (цепочка владения; чужая → 404); `{data:{id,deleted:true}}` |
| POST | `/admin/menu/uploads` | multipart-поле `file` (jpeg/png/webp, ≤5 МБ) → `201 {data:{id, category, url, contentType, sizeBytes, originalName, createdAt}}` — запись реестра файлов тенанта (category `menu`; `id` используется как `imageId` в POST/PATCH товаров); URL абсолютный; >5 МБ → `413 FILE_TOO_LARGE`; иной тип → `415 FILE_TYPE_INVALID`; magic-bytes не совпадают с заявленным mimetype → `415 FILE_TYPE_INVALID` |

> **Единый контракт мутаций модификаторов/опций**: все четыре мутации (POST/PATCH
> модификатора, POST/PATCH опции) возвращают **агрегат** — полную строку модификатора
> (копейки числом) + `options[]`, отсортированные по `sortOrder`. DELETE-маршруты
> возвращают `{id, deleted: true}` без агрегата.

> Admin-CRUD принимает `priceKopecks` (целое) и возвращает сырые строки БД с `priceKopecks` числом — см. раздел «Деньги» ниже.
> Все мутации инвалидируют кэш `menu:{tenantId}` (витрина отражает изменения сразу) и пишут outbox-событие `menu.updated` (aggregateType `menu`, только `/staff`-комната).
> Загруженные фото меню отдаются статикой `/uploads/tenant-<tenantId>/menu/<uuid>.<ext>` ВНЕ `/api`-префикса, с заголовком `Cross-Origin-Resource-Policy: cross-origin`; базовый URL — `API_PUBLIC_URL` (env). Аватары — `/uploads/avatars/<userId>.<ext>` (стабильный ключ, см. раздел «Аватар»).

### Заказы — `/orders`

| Метод | Путь | Доступ | Назначение |
|---|---|---|---|
| POST | `/orders` | public, `Idempotency-Key` | создать заказ; ответ содержит `customerAccessToken` |
| GET | `/orders` | STAFF_ROLES | список заказов тенанта (фильтры: status, type, дата) |
| GET | `/orders/:id` | OptionalAuth | staff видит всё; гость — только с `?token=` |
| PATCH | `/orders/:id/status` | STAFF_ROLES | переход состояния (машина состояний) |
| POST | `/orders/:id/cancel` | STAFF_ROLES | отмена с причиной; очередь/доставка WAITING закрываются, PENDING-платёж → FAILED, PAID-платёж → outbox `refund.requested` (T04) |

Машина состояний: `CREATED → CONFIRMED → COOKING → READY → DELIVERING → COMPLETED`, `CANCELLED` из любого не-terminus. Недопустимый переход → `409 ORDER_INVALID_TRANSITION`; расхождение `version` → `409 ORDER_VERSION_CONFLICT`.

Ответ `GET /orders/:id` содержит поля очереди (L3): **`queuePosition`** (номер позиции в активной
очереди) и **`estimatedMinutes`** (оценка минут). Значения — из **активной** позиции
(`queue_items`, `completedAt IS NULL`): заказ в очереди → числа; заказ не в активной очереди
(ещё не CONFIRMED, позиция закрыта — READY через advance/COMPLETED, отменён) → `null`.
Остальные эндпоинты заказов (`POST /orders`, `PATCH /orders/:id/status`, список) эти поля
всегда возвращают `null` — join очереди выполняет только `getOrder`.

Аддитивные поля ответа заказа (T07) — во всех эндпоинтах `/orders` (создание, список,
`GET /orders/:id`, смена статуса, отмены):

- **`scheduledAt`** (`string|null`, ISO-8601): время предзаказа; `null` — «сейчас».
- **`tableId`** / **`tableLabel`** (`string|null`): QR-стол (DINE_IN); `tableLabel` —
  label стола ИЗ БД (`tables.label`, авторитетный — T06), не клиентское значение.
- **`promoCode`** (`string|null`): промокод заказа. Источник — `promo_redemptions`
  (факт погашения, ⋈ `promo_codes.code`); колонки `promo_code` в `orders` НЕТ
  (намеренно не заводим — источник истины уже есть). Для списка — один пачковый запрос (`fetchPromoCodes`),
  для одиночных ответов — `fetchPromoCode`.

Дополнительные проверки создания (`POST /orders`):

- **Рабочие часы точки**: если `workingHours` задан в формате массива окон
  (`[{day, open, close}]`, день mon..sun, время 'HH:MM', ночное окно close≤open — переход
  через полночь), заказ вне часов → `422 ORDER_NOT_AVAILABLE` «Точка не принимает заказы вне
  рабочих часов». Часы берутся в таймзоне точки (`settings.timezone`), не серверные.
  Not-array/пустой расписание → круглосуточно (сиды пишут пустой массив `[]` —
  демо-точки круглосуточны; dict-формат до миграции `002_working_hours_array.sql`
  парсером не разбирается и тоже трактуется как 24/7).
- **Защита имени клиента**: имя фиксируется только при первой записи клиента по телефону
  (`ON CONFLICT DO NOTHING`); повторный заказ с тем же телефоном имя НЕ переписывает.
  Ответ `customerName` — всегда сохранённое (первое) имя.
- **Правила модификаторов** (L5): обязательный модификатор товара (`is_required`) должен иметь
  минимум одну выбранную опцию; число опций одного модификатора не превышает `max_select`
  (дубликаты одной опции считаются выбором). Нарушение → `422 VALIDATION_ERROR` (details:
  `modifierId`, `maxSelect`, `selected`). Принадлежность опции модификатору и модификатора
  товару проверяется до правил (существующий `VALIDATION_ERROR` «Невалидный модификатор»).
- **QR-стол** (T06): при переданном `tableId` стол проверяется в той же транзакции —
  существует в тенанте и `active=true`, иначе `422 VALIDATION_ERROR` («Стол не найден» /
  «Стол неактивен»). `tableLabel` в заказе берётся ИЗ БД (`tables.label`), клиентское
  значение не доверяется. FK `orders.table_id → tables.id ON DELETE SET NULL`
  (tenant-миграция `018_orders_table_fk.sql`) страхует от прямых записей в обход сервиса;
  удаление стола обнуляет `table_id` истории заказов.

### Платежи — `/payments`

| Метод | Путь | Доступ | Назначение |
|---|---|---|---|
| POST | `/payments` | public* | интент: `{orderId, method, provider?}` → `providerPaymentId`, `confirmationUrl`. **S2:** JWT опционален; гость платит только по СВОЕМУ заказу — `?token=` (customerAccessToken), иначе 403; персонал — по JWT |
| GET | `/payments` | TENANT_OWNER, MANAGER, STAFF | история платежей точки |
| GET | `/payments/:id` | auth (участник тенанта) | статус платежа. **S2:** персонал — любой; гость — только по `?token=` заказа этого платежа, иначе 403 |
| POST | `/payments/webhooks/:provider` | public | колбэк провайдера, HMAC-подпись по rawBody |

Mock-провайдер: подпись `x-mock-signature` = HMAC-SHA256(`PAYMENTS_WEBHOOK_SECRET`, rawBody).
Смоук: `npm run mock:pay -- <providerPaymentId> [succeeded|failed]`.

### Уведомления — `/notifications`

| Метод | Путь | Доступ | Назначение |
|---|---|---|---|
| POST | `/notifications/push-subscribe` | public | сохранить VAPID-подписку |
| DELETE | `/notifications/push-subscribe` | public | удалить подписку (endpoint в теле/query) |
| GET | `/notifications` | TENANT_OWNER, MANAGER, STAFF | журнал уведомлений (notification_log) |
| POST | `/notifications/telegram/link` | auth (любая роль) | выпуск подписанной ссылки привязки Telegram (HMAC, TTL 15 мин, одноразовая; throttle 5/мин) → `{url, linkToken, expiresAt}`; без `TELEGRAM_BOT_TOKEN` → 422 |
| GET | `/notifications/telegram/status` | auth | `{linked}` своего аккаунта (chatId наружу не отдаётся) |
| DELETE | `/notifications/telegram/link` | auth | отвязка Telegram своего аккаунта → `{ok:true}` |

### Персонал тенанта — `/tenant/staff` (R1.3a)

| Метод | Путь | Доступ | Назначение |
|---|---|---|---|
| GET | `/tenant/staff` | TENANT_OWNER, MANAGER | список пользователей точки (без хешей) |
| POST | `/tenant/staff/invite` | TENANT_OWNER | `{email\|phone, role MANAGER\|STAFF\|COURIER}` → `{code, role, expiresAt}` (код sha256+salt, TTL 7 д) |
| POST | `/tenant/staff/accept` | public | `{code, name, password min 8}` → создать пользователя с ролью инвайта; поиск по **всем активным** инвайтам тенанта (S15: раньше — только последние 20; истёкший/consumed → 422) |
| PATCH | `/tenant/staff/:id/role` | TENANT_OWNER | `{role}` — смена роли |
| POST | `/tenant/staff/:id/deactivate` | TENANT_OWNER | деактивация + отзыв всех refresh-семей |
| POST | `/tenant/staff/:id/reactivate` | TENANT_OWNER | реактивация |

Инварианты: роль OWNER не выдаётся инвайтом; последнего OWNER нельзя понизить/деактивировать;
себя нельзя деактивировать; email/phone глобально уникальны (409); занятый/истёкший/
использованный инвайт → 422; MANAGER — только чтение (403 на мутации). Аудит:
`staff.invited`/`staff.accepted`/`staff.role_changed`/`staff.deactivated`/`staff.reactivated`.

### Доставка — `/tenant/delivery` (фича `delivery`, план ≥ BUSINESS)

| Метод | Путь | Доступ | Назначение |
|---|---|---|---|
| POST | `/tenant/delivery/calculate-fee` | public | тариф+зона по точке (turf point-in-polygon + haversine) |
| GET | `/tenant/delivery` | TENANT_OWNER, MANAGER | список доставок |
| GET | `/tenant/couriers` | TENANT_OWNER, MANAGER, STAFF | справочник курьеров точки |
| POST | `/tenant/delivery/:id/assign` | TENANT_OWNER, MANAGER | назначить курьера |
| PATCH | `/tenant/delivery/:id/status` | TENANT_OWNER, MANAGER, COURIER | статус доставки; **S8**: COURIER — только назначение своего курьерского профиля (`couriers.userId`), чужая доставка → `403 FORBIDDEN` (проверка до переходов статуса) |

Вне зоны `calculate-fee` возвращает `{inZone: false, fee: null, distanceMeters: null,
estimatedMinutes: null}` **без ошибки** (200). `422 DELIVERY_OUT_OF_ZONE` бросает только
создание заказа (checkout, `orders.service` — адрес доставки вне зоны). `deliveryAddress.lat/lon`
**опциональны**: если координат нет (витрина отдаёт только текст), проверка зоны и дистанция
пропускаются, тариф = базовый.

### Курьер — `/courier` (роль COURIER, фича `delivery`)

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/courier/delivery` | лента назначенных доставок |
| GET | `/courier/delivery/:id` | деталь своего назначения (+ `history` по таймстампам); чужая → 404 |
| POST | `/courier/delivery/:id/accept` | принять доставку |
| GET | `/courier/earnings?from&to` | заработок за период (ISO-даты `YYYY-MM-DD`, по умолчанию последние 30 дней) |

Элемент ленты/детали (`DeliveryResponse`, R1.1a — аддитивно, `id`/`fee` сохранены):
`deliveryId` (= `id`), `orderId`, `status`, `courierId`, `courierName`,
`customerName`/`customerPhone` (карточка клиента заказа; `null` — гость без карточки),
`amount` (сумма заказа, строка), `tariff`/`fee` (тариф доставки, строка),
`distanceMeters`, `estimatedMinutes`, `actualMinutes`, `deliveryAddress` (jsonb) +
`deliveryAddressText`/`lat`/`lon` (распарсено из него), `createdAt`,
`assignedAt`/`pickedUpAt`/`deliveredAt`. Деталь добавляет `history: [{status, at}]` —
милистоны по таймстампам (WAITING→ASSIGNED→PICKED_UP→DELIVERED; отдельной таблицы
истории нет). Контракт виден только владельцу-назначению: чужая доставка → `404`.

### Курьерская подсистема — реестры волн K1–K7 (план; канон `docs/courier-system.md`)

Аддитивно к существующим контрактам; конверт `{data}` и формат ошибок не меняются.
Realtime-реестр — `docs/realtime.md` §«Курьерская подсистема»; env-реестр —
`docs/courier-env.md`; шаблоны уведомлений — ниже. Реализуется волнами K1–K7.

**courier (роль COURIER + membership; мутирующие — @Throttle):**

| Метод | Путь | Назначение |
|---|---|---|
| POST | `/courier/register` | заявка: users(COURIER)+couriers(PENDING); тело: email/пароль/имя/телефон/transportType/agreementVersion='v1' (фиксация agreed_at; без версии → 422) |
| GET | `/courier/profile` | статус допуска, зона, готовность, K2 `geoFresh` (свежесть geo-presence ≤ GEO_FRESHNESS_SECONDS), статистика |
| PUT | `/courier/zone` | полигон зоны (валидация K1; запрет при активной доставке) |
| POST | `/courier/ready` | `{ready, lat, lon}`; предусловия готовности; выключение всегда разрешено |
| GET | `/courier/offers` | активный оффер (polling-фолбэк) |
| POST | `/courier/offers/:id/accept` | атомарный claim; закрытый оффер → 409 OFFER_CLOSED |
| POST | `/courier/offers/:id/decline` | `{reason}` из справочника |
| POST | `/courier/deliveries/:id/pickup` | `{code, lat, lon}` — код выдачи + geo у точки |
| POST | `/courier/deliveries/:id/depart` / `…/arrive` | PICKED_UP→DELIVERING / →ARRIVED |
| POST | `/courier/deliveries/:id/confirm` | `{code?}` или `{report:{lat,lon,accuracyM,photoFileId?,note}}` |
| POST | `/courier/deliveries/:id/cancel` | `{reason}`; только до PICKED_UP |
| POST | `/courier/deliveries/:id/incident` | `{type, note, lat, lon}`; после PICKED_UP |
| GET | `/courier/deliveries/active` / `…/history` / `/courier/stats` | активная, история, статистика |

Существующий `POST courier/delivery/:id/accept` сохраняется для ручного назначения, но
требует PENDING-оффер либо ASSIGNED на этого курьера; все переходы — через transition-service.

**tenant (OWNER/MANAGER):**

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/tenant/couriers?approval=…` | список + заявки на допуск |
| POST | `/tenant/couriers/:id/approve\|reject\|block\|unblock` | `{reason}`; решения допуска |
| GET | `/tenant/couriers/:id/journal` / `…/stats` | журнал и статистика курьера |
| GET | `/tenant/delivery/:id/journal` | полная хронология доставки (delivery_events) |
| GET | `/tenant/delivery/:id/pickup-code` | plaintext код выдачи персоналу (только активная доставка) |
| POST | `/tenant/delivery/:id/arbitrate` | `{decision: DELIVERED\|NOT_DELIVERED, responsible: COURIER\|CUSTOMER\|TENANT, note}` |
| POST | `/tenant/delivery/:id/requeue` | ручной перезапуск диспетчеризации |
| GET | `/tenant/analytics/couriers` | дашборд норм (K6) |

**client (proof: orderToken или CUSTOMER-JWT — существующий механизм):**

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/client/orders/:id/delivery` | статус, ETA, код получения (plaintext, только владельцу), позиция курьера (проекция) |
| POST | `/client/orders/:id/confirm-delivery` | код опционален — кнопка |
| POST | `/client/orders/:id/dispute` | `{reason}` — «не получил» |

Коды: `crypto.randomInt` 4 цифры; в БД только sha256, сравнение constant-time; plaintext не
логируется. Подбор кодов — Redis-счётчик попыток ≤ CODE_MAX_ATTEMPTS (5), затем лок+событие.

**Шаблоны уведомлений (seed public, snake_case slug'и — стиль существующих):**

- courier: `courier.approved`, `courier.rejected`, `courier.blocked`, `delivery.offer`
  (push+socket), `delivery.geo_lost`;
- client: `delivery.assigned`, `delivery.eta_near`, `delivery.arrived`,
  `delivery.confirm_request`, `delivery.geo_lost`;
- staff/owner: `delivery.escalated`, `delivery.reported`, `delivery.disputed`,
  `courier.sanction_warning`.

Каналы — существующие push/Telegram/email. ⚠ Existing gap: `NOTIFICATION_MAP` маппит
`order.status_changed` → slug `order_status_changed`, которого в seed нет — чинится в волне
шаблонов (добавлением slug'а, аддитивно).

Реализовано в K2: seed-слаг `delivery_geo_lost` (snake_case — стиль K1 `courier_approved`;
в списке выше каноническое доменное имя `delivery.geo_lost`). Один шаблон общий для
курьера и клиента: `NOTIFICATION_MAP` `courier.geo_lost` → `delivery_geo_lost`; customerId
резолвится из `vars.orderId` (`source='active_order'`); `source='shift'` без заказа —
уведомление пропускается (курьер informed через `/staff` realtime).

### Живая геопозиция курьера (R1.1c, Prompts 18)

| Канал | Событие/путь | Назначение |
|---|---|---|
| socket `/staff` | `courier:location {deliveryId, lat, lon}` | публикация курьером; троттл 5 с; только владелец активного назначения (`ASSIGNED`/`PICKED_UP`/`DELIVERING`) |
| socket `/client` | `delivery:location {deliveryId, orderId, lat, lon, recordedAt}` | проекция подписчикам комнаты `order:{orderId}` (владение доказано `orderToken`/JWT) |
| REST | `GET /orders/:id` | поле `lastCourierLocation` при активной доставке, иначе `null` |
| REST (совместимость) | `POST /courier/delivery/:id/location` | тот же upsert точки; 404/409/422 при нарушениях |
| REST (совместимость) | `GET /tenant/orders/:orderId/courier-location?token=` | последняя точка по гостевому токену |

Последняя точка хранится **только в Redis** (`courier:location:{tenantId}:{deliveryId}`,
TTL 120 с). История трека не пишется и не попадает в бэкапы: миграция
`007_courier_locations.sql` откатывается миграцией `008_drop_courier_locations.sql`.
Координаты ограничены диапазонами широты/долготы; не-владелец и завершённая
доставка не публикуют точку.

### Отмена заказа клиентом — `POST /orders/:id/cancel-by-customer` (R1.5a)

- Доступ: CUSTOMER-JWT (владелец — своя карточка `customers` по email/телефону)
  либо гостевой `customerAccessToken` из `?token=`. Чужой заказ → `404`.
- Тело: `{ reason: string 1–200, version?: number }`. Статусы — только
  `CREATED`/`CONFIRMED`; окно — `tenant_settings.cancel_settings.cancelWindowMin`
  (по умолчанию 5 минут, tenant-миграция `006_cancel_window.sql`); иначе —
  `409 ORDER_INVALID_TRANSITION`. Несовпадение version → `409 ORDER_VERSION_CONFLICT`,
  неверная причина → `422`.
- В одной транзакции: `CANCELLED` + version+1 + `cancelledAt`/`cancelReason`,
  закрытие активной позиции очереди, доставка `WAITING` → `CANCELLED` и
  PENDING-платёж → `FAILED` (зеркало стафф-пути, T05), outbox `order.status_changed` и `queue.updated`
  (борд/трекинг обновляются realtime). Оплаченный заказ → outbox `refund.requested`,
  stub-процессор переводит платёж в `REFUNDED` (реальный шлюз возврата не подключён).

### Очередь — `/tenant/queue` (STAFF_ROLES, фича `queue`, план ≥ BASIC)

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/tenant/queue` | очередь заказов (station-борд) |
| POST | `/tenant/queue/recompute` | пересчёт позиций очереди |
| POST | `/tenant/queue/:orderId/advance` | продвинуть заказ по станциям (только из COOKING) |
| POST | `/tenant/queue/:orderId/complete` | завершить позицию |

Sequencing: заказ входит в очередь на `CONFIRMED`; `COOKING` фиксирует `startedAt`.
`advance` возможен **только для заказа в статусе `COOKING`**: иначе — `409
ORDER_INVALID_TRANSITION` и никаких мутаций (позиция очереди и статус не меняются;
CONFIRMED-заказ сначала переводят в COOKING через `PATCH /orders/:id/status`).
Позиция закрывается после последней станции, заказ автоматически переходит
**`COOKING → READY`** (readyAt, version+1, outbox `order.status_changed`).
**Ручной `PATCH /orders/:id/status` со `status: READY`** (из COOKING) закрывает
активную позицию очереди так же, как финальный advance (B): борд заказ больше не
содержит, `getOrder` отдаёт `queuePosition/estimatedMinutes = null`, outbox
`queue.updated` — в той же транзакции. advance и ручной PATCH эквивалентны по
side-эффектам очереди; delivery/платежи на READY НЕ трогаются (это семантика
COMPLETED). Все мутации очереди и статусов берут tenant-лок очереди ПЕРЕД строками
orders/queueItems (deadlock-free порядок локов).

### Настройки тенанта — `/tenant/settings`

| Метод | Путь | Доступ | Назначение |
|---|---|---|---|
| GET | `/tenant/info` | **public** | публичная инфа о точке для витрины: имя/статус/план/телефон + настройки (logo, colors, hours, зона, тарифы) |
| GET | `/tenant/settings` | auth (участник) | настройки точки (в т.ч. `maxStorageBytes` — квота хранилища, фаза 5) |
| PATCH | `/tenant/settings` | TENANT_OWNER, MANAGER | патч настроек (логотип, часы, зона, тарифы) |

`maxStorageBytes` (число байт, дефолт 1 ГиБ, `0` = безлиммит) присутствует
в ответе настроек, но **read-only**: `settingsPatchSchema` его не принимает
(PATCH не меняет квоту; см. «Квота хранилища» в разделе файлов).

`workingHours` — jsonb; контракт чтения/проверки часов — **массив окон**
`[{ "day": "mon", "open": "10:00", "close": "23:00" }, ...]` (день mon..sun, 'HH:MM',
несколько окон на день допустимы, close≤open — ночное окно через полночь).
Не-массив/пустой/все записи невалидны → расписание отсутствует → точка круглосуточна.

### Файлы тенанта — `/tenant/files` (TENANT_OWNER, MANAGER)

Менеджер файлов: реестр загруженных файлов (таблица `files` тенантовой схемы)
+ хранилище провайдера (`STORAGE_PROVIDER`: local-диск или Яндекс.Облако Object
Storage). Ключ в провайдере — `tenant-<tenantId>/<category>/<uuid>.<ext>`
(изоляция на уровне префикса); `key` в API НЕ наружу, только `url`.

| Метод | Путь | Доступ | Назначение |
|---|---|---|---|
| GET | `/tenant/files` | TENANT_OWNER, MANAGER | список живых файлов (query `category` — фильтр, опционально); новые первыми, ≤500 |
| GET | `/tenant/files/usage` | TENANT_OWNER, MANAGER | сводка: `{ usedBytes, fileCount }` (основа квоты, фаза 5) |
| GET | `/tenant/files/:id` | TENANT_OWNER, MANAGER | карточка файла (404 — нет/чужой/удалён) |
| POST | `/tenant/files/upload?category=…` | TENANT_OWNER, MANAGER | multipart-поле `file` + query `category` (обязателен) → 201 запись |
| DELETE | `/tenant/files/:id` | TENANT_OWNER, MANAGER | soft-delete: `deleted_at` + outbox `file.deleted` (физическое удаление из облака асинхронно) |

Запись файла (`data`): `{ id, category, url, contentType, sizeBytes, originalName, createdAt }`.
`category` — enum `menu | avatar | logo | banner | other` (zod; CHECK в миграции 011).
Валидация загрузки — общий `assertImageFile`: jpeg/png/webp (magic bytes), ≤5 МБ
(413 FILE_TOO_LARGE / 415 FILE_TYPE_INVALID / 422 без файла или кривой категории).
Файлы публичны на чтение (local: `/uploads/<key>`; YC: `<endpoint>/<bucket>/<key>`).

**Квота хранилища (фаза 5).** У тенанта `tenant_settings.max_storage_bytes`
(миграция 012, дефолт 1 ГиБ = 1073741824; `0` = безлиммит). Проверка в
`upload`: строка настроек берётся `FOR UPDATE` (параллельные загрузки
сериализуются), сумма живых файлов + новый файл > лимит →
**422 STORAGE_QUOTA_EXCEEDED** `{ details: { usedBytes, maxBytes, attemptedBytes } }`;
объект, уже загруженный в провайдера, удаляется (без сирот). При переходе
`usedBytes/maxBytes ≥ 90%` (снизу вверх, в той же транзакции) пишется outbox
`storage.quota_warning` → telegram-предупреждение владельцам тенанта
(идемпотентно по eventId через notification_log). `maxStorageBytes` в
`GET/PATCH /tenant/settings` — только чтение (PATCH не принимает квоту).

### Аналитика

| Метод | Путь | Доступ | Назначение |
|---|---|---|---|
| GET | `/tenant/analytics/orders` | TENANT_OWNER, MANAGER | сводка по заказам |
| GET | `/tenant/analytics/extended` | TENANT_OWNER, MANAGER + PREMIUM | расширенная аналитика |
| GET | `/platform/analytics` | SUPER_ADMIN | платформенные метрики |

### Реклама — `/ads`

| Метод | Путь | Доступ | Назначение |
|---|---|---|---|
| GET | `/ads` | public | подбор креативов (freq cap 3/час на сессию через Redis) |
| POST | `/ads/impressions` | public | регистрация показа |
| POST | `/ads/clicks` | public | регистрация клика |

Платформа (`/platform/ads`, SUPER_ADMIN): `GET /`, `POST /`, `PUT /:id`, `POST /:id/creatives`,
`DELETE /:id`, `DELETE /:id/creatives/:creativeId`, `GET /stats` (B-SA4, см. ниже).
Тенант (`/tenant/ads`, TENANT_OWNER/MANAGER, фича `ads`): `GET /` — креативы тенанта.
Кампании хранятся в `public`-схеме; `tenantId = null` — глобальная кампания.
Глобальная кампания «My Home 3D» ведёт на **внешний продукт** (D): `ctaUrl` —
абсолютный URL (`MY_HOME_3D_URL`, дефолт `https://myhome3d.ru`), НЕ `/menu`;
`imageUrl = null`. Креативы кампании идемпотентно обновляются при повторном seed.
`imageUrl`/`ctaUrl` креативов — только протоколы `http:`/`https:` (**S7**):
`javascript:`/`data:`/`vbscript:` отклоняются валидацией DTO → `422 VALIDATION_ERROR`
(stored XSS-вектор через href на витрине).

### Платформа — реклама: удаление и статистика (SUPER_ADMIN, B-SA4)

| Метод | Путь | Ответ | Ошибки |
|---|---|---|---|
| DELETE | `/platform/ads/:id` | `{data:{id, deleted:true}}` — жёсткое удаление кампании; креативы и показы/клики сносятся FK-каскадом (`onDelete: cascade`) | 404 — кампания; 422 — невалидный `:id` |
| DELETE | `/platform/ads/:id/creatives/:creativeId` | `{data:{id, deleted:true}}` — креатив + его показы/клики каскадом | 404 — кампания или креатив вне кампании; 422 — невалидный id |
| GET | `/platform/ads/stats` | `{data:[{campaignId, impressions, clicks, ctr}]}` — агрегат по ВСЕМ кампаниям, включая нулевые | — |

- `ctr` — число: CTR-процент `clicks/impressions*100`, округление до 2 знаков;
  при `impressions = 0` → `0`. Агрегат — `GROUP BY campaign_id` по
  `ad_impressions`/`ad_clicks` (живой счёт, без ночных агрегатов).
- Redis freq-cap (3 показов/час на сессию) при удалении не чистится —
  ключи истекают сами (TTL 1 час).
- Аудит: `campaign.deleted` / `creative.deleted` (entityType `campaign`/`creative`,
  entityId = id, before = `{id, name}`, tenantId = тенант кампании — `null`
  для глобальной). Outbox-событий нет.

### Платформа — `/platform/tenants` (SUPER_ADMIN)

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/platform/tenants` | список тенантов (пагинация), с живыми полями статистики 30d |
| POST | `/platform/tenants` | создать тенант (проект схемы `tenant_{slug}`) |
| PATCH | `/platform/tenants/:id/status` | ACTIVE / SUSPENDED |
| PATCH | `/platform/tenants/:id/plan` | FREE / BASIC / BUSINESS / PREMIUM |
| GET | `/platform/audit` | журнал аудита (`?tenantId=`, `?limit=`) |
| GET | `/platform/subscriptions` | подписки + joined-данные точки |

`GET /platform/tenants` — каждый элемент дополнительно содержит:

| Поле | Тип | Смысл |
|---|---|---|
| `ordersCount30d` | number | число заказов точки за последние 30 дней (исключая `CANCELLED`) |
| `revenue30d` | string | сумма рублей тех же заказов («750.00», контракт денег) |

Считается **живьём** агрегацией по `orders` тенанта (не из ночных агрегатов
`order_stats_daily`) — данные актуальны всегда, включая текущий день. Только
добавление полей: прежние поля ответа не изменились.

### Платформа — `/platform/users` (SUPER_ADMIN, B-SA1)

Кросс-тенантное управление пользователями (`public.users` + joined-тенант
для slug/name). Валидация — zod через `zodPipe`.

| Метод | Путь | Тело/Query | Ответ | Ошибки |
|---|---|---|---|---|
| GET | `/platform/users` | `?tenantId=` (uuid), `?role=` (значение enum `user_role`), `?isActive=` (boolean), `?search=` (ilike по email/name/phone), `page`/`pageSize` | `{data:[{id, email, phone, name, role, tenantId, tenantSlug, tenantName, isActive, lastLoginAt, createdAt}], meta}` | 422 — невалидный query |
| PATCH | `/platform/users/:id/role` | `{role: TENANT_OWNER\|MANAGER\|STAFF\|COURIER}` | `{data:{id, …user}}` | 404 — пользователь; 422 — `SUPER_ADMIN`/`CUSTOMER` платформой не выдаётся; 409 — смена собственной роли; 409 — понижение последнего активного `TENANT_OWNER` точки |
| PATCH | `/platform/users/:id/status` | `{isActive: boolean}` | `{data:{id, …user}}` | 404; 409 — деактивация себя; 409 — деактивация последнего активного `TENANT_OWNER`; деактивация гасит refresh-семьи (`revokeAllForUser`) |
| POST | `/platform/tenants/:id/owner` | `{name, email, password?}` | `{data:{user, temporaryPassword}}` — `temporaryPassword` только когда `password` не задан (генерирует платформа; паритет `POST /platform/tenants`) | 404 — тенант; 409 — у тенанта уже есть активный `TENANT_OWNER`; 409 — email занят (`details.field='email'`) |
| POST | `/platform/staff/invite` | `{tenantId, role: MANAGER\|STAFF\|COURIER, email?, phone?}` | `{data:{code, role, expiresAt}}` — паритет `POST /tenant/staff/invite` (код одноразовый, TTL 7 дней) | 404 — тенант; 409 — email/phone уже зарегистрирован (`details.field`) |

Аудит: `user.role_changed`, `user.deactivated`/`user.reactivated`,
`owner.created`, `staff.invited` (entityType `user`/`tenant`). Принятие
инвайта — существующий публичный `POST /tenant/staff/accept`, новая механика
не требуется.

### Платформа — подписки и инвойсы (SUPER_ADMIN, B-SA2)

| Метод | Путь | Тело/Query | Ответ | Ошибки |
|---|---|---|---|---|
| GET | `/platform/subscriptions` | — | форма строки: `{id, tenantId, tenantSlug, tenantName, plan, amount, status, currentPeriodEnd, nextBillingAt}`. **Аддитивно: `id`** — id подписки для `:id` в PATCH/POST (без него операции недоступны); `tenantId` уже был — потребителю не нужен поиск тенанта по slug | — |
| GET | `/platform/invoices` | `?tenantId=`, `?status=PENDING\|PAID\|VOID`, `page`/`pageSize` | `{data:[{id, tenantId, tenantSlug, tenantName, subscriptionId, amount, status, provider, providerInvoiceId, paidAt, createdAt}], meta}` — `amount` строка рублей («990.00») | 422 |
| PATCH | `/platform/subscriptions/:id/status` | `{status: ACTIVE\|PAST_DUE\|CANCELLED}` | `{data: subscription}` — форма как в списке (`id, tenantId, tenantSlug, tenantName, plan, amount, status, currentPeriodEnd, nextBillingAt`) | 404 |
| POST | `/platform/subscriptions/:id/renew` | — | `{data: subscription}` — период +30 дней от `max(now, currentPeriodEnd)`, статус `ACTIVE`, `graceUntil=null`, `nextBillingAt` = новый конец периода; создаётся PENDING-инвойс периода (сумма = `amountKopecks` подписки, provider `mock`) | 404 |

- `CANCELLED` у подписки НЕ отменяет тенант — отмена точки отдельна:
  `PATCH /platform/tenants/:id/status`.
- Смена статуса не трогает `currentPeriodEnd`/`nextBillingAt`/`graceUntil`
  (только `status` + `updatedAt`); продление — единственный путь сдвига дат.
- Аудит: `subscription.status_changed`, `subscription.renewed`. Outbox-события
  `subscription.status_changed`/`subscription.renewed` (потребитель — realtime
  `/platform`, задача F-SA13).
- Сид инвойсов (идемпотентный, только при пустой таблице `invoices`):
  demo-shaurma — 2 PAID (прошлые периоды) + 1 PENDING (текущий); costroma-grill
  — 1 PENDING; provider `mock`.

### Платформа — настройки (SUPER_ADMIN, B-SA3)

Глобальные настройки платформы: key-value таблица `public.platform_settings`
(`key` varchar(64) PK, `value` jsonb, `updated_at`, `updated_by`). Тип значения
задается реестром zod-схем по ключу (`SETTING_VALUE_SCHEMAS`): новый тип
настройки = расширение реестра (релиз backend); произвольные ключи не
принимаются.

| Метод | Путь | Тело/Query | Ответ | Ошибки |
|---|---|---|---|---|
| GET | `/platform/settings` | — | `{data:[{key, value, updatedAt}]}` — сортировка по key | — |
| GET | `/platform/settings/:key` | — | `{data:{key, value, updatedAt}}` | 404 — настройка отсутствует; 422 — невалидный формат ключа |
| PATCH | `/platform/settings/:key` | `{value}` — валидация по реестру ключа | `{data:{key, value, updatedAt}}` — upsert: обновление существующего или создание нового ключа из реестра | 422 — неизвестный ключ или невалидное значение |
| DELETE | `/platform/settings/:key` | — | `{data:{key, deleted:true}}` | 404 — настройка отсутствует |

Реестр значений (zod):

| Ключ | Значение | Сид |
|---|---|---|
| `billing.currency` | строка ISO-4217: 3 заглавные буквы | `"RUB"` |
| `billing.plans` | полный map цен тарифов (копейки/месяц): `{FREE, BASIC, BUSINESS, PREMIUM}`, все целые ≥ 0; строгий объект (лишние ключи → 422) | `{"FREE":0,"BASIC":99000,"BUSINESS":249000,"PREMIUM":499000}` |
| `feature_flags` | `{string: boolean}` — фича-флаги платформы | `{}` |

- Потребители `billing.plans`: `changePlan` и `ensureSubscription` (создание
  тенанта/смена плана) читают цены отсюда; если строка отсутствует или
  повреждена — fallback на встроенную константу `DEFAULT_PLAN_PRICES`
  (зеркалит сид). Удаление настройки (`DELETE`) допустимо для любого ключа —
  потребители деградируют к fallback.
- Фикс: смена плана на `FREE` больше не отсеивается truthiness-проверкой цены
  (цена 0 — валидное значение): проверка «план есть в map цен».
- Аудит: `setting.created` (upsert-создание), `setting.updated` (before/after
  значения), `setting.deleted` (before-значение); entityType `setting`,
  entityId = ключ, actor — `audit_logs.userId`. Outbox-событий нет.
- Миграция `006_platform_settings.sql`: таблица + сид трёх ключей,
  идемпотентна (`IF NOT EXISTS` + `ON CONFLICT (key) DO NOTHING`).

---

### Платформа — шаблоны уведомлений (SUPER_ADMIN, B-SA4′)

Платформенный CRUD шаблонов уведомлений: таблица `public.notification_templates`
(`slug` varchar(100) UNIQUE, `title_template`, `body_template`, `channels`
text[], `is_active`, created/updated_at — DDL в `000_init.sql`, демо-данные
сидируются upsert-ом по slug в `seed.ts`). Потребитель — `NotificationsService.send`:
шаблон ищется по slug с `isActive=true`; удалённый или деактивированный шаблон
пропускается с warn-логом (деградация: событие не доставляется, ошибок нет).

| Метод | Путь | Тело/Query | Ответ | Ошибки |
|---|---|---|---|---|
| GET | `/platform/notification-templates` | — | `{data:[{id, slug, titleTemplate, bodyTemplate, channels, isActive, createdAt, updatedAt}]}` — сортировка по slug; даты — ISO-строки | — |
| GET | `/platform/notification-templates/:id` | — | `{data: <строка шаблона>}` | 404 — шаблон отсутствует; 422 — невалидный uuid |
| POST | `/platform/notification-templates` | `{slug, titleTemplate, bodyTemplate, channels, isActive?}` | `{data: <строка шаблона>}` — `isActive` по умолчанию `true` | 409 — slug занят (pre-check, поле `slug` в details); 422 — невалидные slug/тексты/каналы |
| PATCH | `/platform/notification-templates/:id` | частичное `{slug?, titleTemplate?, bodyTemplate?, channels?, isActive?}` | `{data: <строка шаблона>}` — `updatedAt` проставляется сервисом (триггера нет) | 404; 409 — новый slug занят другим шаблоном; 422 |
| DELETE | `/platform/notification-templates/:id` | — | `{data:{id, deleted:true}}` | 404; 422 — невалидный uuid |

Валидация (zod, `dto/platform-templates.dto.ts`, единственный источник DTO):

- `slug` — `^[a-z0-9][a-z0-9_-]{0,99}$` (1–100 символов, паритет varchar(100);
  конвенция сида — нижний регистр, цифры, подчёркивание/дефис);
- `titleTemplate` — 1–200 символов; `bodyTemplate` — 1–5000 символов
  (плейсхолдеры `{{имя}}` рендерит `template-renderer.ts`);
- `channels` — НЕпустой массив `PUSH | EMAIL | SMS` без дублей (SMS — легаси-значение
  в сидах/БД: канал выключен, `SMS_ENABLED=false`, сообщения только логируются);
- `isActive` — boolean, опциональный.

- Аудит (семантический, `recordAudit`): `template.created` (after),
  `template.updated` (before/after), `template.deleted` (before); entityType
  `template`, entityId = id шаблона, tenantId — `null` (шаблоны глобальны).
- Миграций нет: таблица и сид уже существуют (`000_init.sql`, `seed.ts`);
  повторный seed обновляет title/body/channels существующих slug
  (`ON CONFLICT (slug) DO UPDATE`) — ручные правки платформы к сидам не
  восстанавливаются принудительно, только при изменении demo-данных в `seed.ts`.

---

## Деньги: контракт

- Публичные ответы: `"price": "250.00"`, `priceDelta`, `amount`, `total` — строки руб+копейки.
- Admin-CRUD меню: вход `priceKopecks: 25000` (целое), ответ — сырая строка БД с `priceKopecks` числом. Витрина и касса работают с целыми копейками; это осознанное отклонение от «везде строки» ради точности админки (никаких float-потерь при редактировании).

## Пагинация

Query: `page` (≥1, дефолт 1), `pageSize` (1–100, дефолт 20). Ответ: `meta: { page, pageSize, total }`.

## Health

```
GET /health/ready
200 → { "status": "ok", "checks": { "postgres": "ok", "redis": "ok" }, "timestamp": "..." }
```
При недоступности инфраструктуры — `503` со списком упавших проверок.