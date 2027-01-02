# Безопасность

## Пароли — scrypt (node:crypto)

`src/common/security/password.ts`. Параметры: **N=32768, r=8, p=1**, соль 16 байт, keylen 64.
`maxmem: 64 MiB` — дефолтный лимит Node (32 MiB = 128·N·r) не хватает, без него scrypt падает.

Формат хеша в БД: `scrypt$32768$8$1$<saltHex>$<hashHex>`.
Сверка — `timingSafeEqual` (константное время), пароль нормализуется в NFKC.
**bcrypt/argon2 запрещены** (нативные модули с компиляцией) — только `node:crypto`.

## JWT и refresh-семьи

- Access: JWT (HS256, `JWT_ACCESS_SECRET`), TTL 15 мин. Payload: `sub`, `role`, `tenantId`,
  `email`, `emailVerified` (A3: `passwordHash != null` при выдаче — аккаунт С паролем;
  passwordless-гость и старые токены claim'а не имеют → false).
  **S9**: верификация жёсткая — алгоритм зафиксирован `HS256` (`algorithms`, нет
  alg-substitution), `issuer`/`audience` проставляются при sign и сверяются при verify
  (`src/common/auth/jwt-options.ts` — JwtAuthGuard + 3 realtime-гейтвея); fail-fast в
  production: `JWT_ACCESS_SECRET` ≥32 символов, плейсхолдеры (`change-me`/…) запрещены.
- Refresh: **opaque** токен = `randomBytes`, в БД хранится только sha256-хэш + `familyId`.
- Ротация **атомарная** (P1): `UPDATE ... SET revokedAt ... WHERE ... AND revokedAt IS NULL
  RETURNING` — claim-ом выигрывает ровно один конкурент. Исходы повторного/параллельного запроса
  дискриминируются по outcome:
  - успех → 201, новая пара в той же семье;
  - токен уже заменён конкурентом (race-проигравший) → `401 TOKEN_INVALID`, семья НЕ гасится
    (достаточно одного тихого ретрая — параллельные запросы клиента с одним токеном);
  - токен погашен и не был заменён (reuse/украденный) → `401 TOKEN_REUSED` + отзыв всей семьи
    (украденный токен аннулирует легитимную сессию атакующего сценария);
  - неактивный/истёкший/отсутствующий → `401 TOKEN_INVALID`.
- `POST /auth/logout` — отзыв refresh-токена.
- Access-JWT несёт claim `familyId` (id текущей refresh-семьи; старые токены без него
  обрабатываются безопасным фолбэком).

## Refresh-токен — httpOnly-cookie (S3, P0)

Раньше пара токенов возвращалась в JSON-теле, а фронтенд хранил refreshToken в
JS-доступной cookie — XSS вычитывал долгоживущий токен и угонял refresh-семью.
Исправление (`src/common/http/refresh-cookie.ts`):

- **Тело больше не содержит refreshToken**: все эндпоинты выдачи пары
  (login/register/customer-register/otp-verify/refresh) ставят httpOnly-cookie
  `refresh_token` и возвращают только accessToken (+user).
- Флаги cookie: `HttpOnly` (document.cookie не видит), `SameSite=Lax` (браузер не
  прикладывает cookie к cross-site POST), `Path=/`, `Secure` в production,
  `MaxAge=REFRESH_TTL_DAYS` (дефолт 7 дней). NOTE: `SameSite=None` из ТЗ не
  применялся — фронтенд и API в dev на одном site (localhost, разные порты =
  same-site), а cross-site-сценарий закрывается CSRF-guard'ом ниже;
  `SameSite=None` потребовал бы обязательного `Secure` и ломал бы dev по http.
  Отклонение задокументировано осознанно.
- `POST /auth/refresh` / `POST /auth/logout`: токен читается из cookie; тело
  `{refreshToken}` — легаси-фолбэк для не-браузерных клиентов (опционально, тело
  может отсутствовать вовсе). Logout идемпотентен: cookie гасится всегда.
- CORS `credentials: true` уже включён; фронтенд шлёт запросы с
  `credentials: 'include'` и заголовком `X-Requested-With` (см. frontend
  docs/security.md).
- **CSRF-guard cookie-эндпоинтов** (`src/common/guards/cookie-csrf.guard.ts`,
  S3-доводка): на refresh/logout обязательны (1) кастомный заголовок
  `X-Requested-With` (непустое значение — чужой origin не ставит кастомный
  заголовок без CORS-preflight, а whitelist preflight не пропустит) и
  (2) если прислан `Origin` — он обязан быть в Origin-whitelist (тот же
  предикат, что в CORS main.ts: `src/common/http/cors-origins.ts` —
  платформенный домен, CORS_EXTRA_ORIGINS, поддомены тенантов, dev-localhost
  только в development). Иначе 403 FORBIDDEN. Не-браузерные клиенты Origin не
  присылают, но заголовок из п.1 обязаны нести все.
- Доказано e2e `auth-refresh-cookie.e2e-spec.ts` (T1–T6: cookie-ротация,
  CSRF без заголовка → 403, чужой Origin → 403, whitelist-origin → 201) и юнит
  `refresh-cookie.spec.ts`, `cors-origins.spec.ts`; обновлены refresh-race/
  staff-flow/platform-users/password-change e2e (заголовок на refresh/logout).

## Сброс пароля (S4)

Раньше `POST /auth/password-request` возвращал явные `404` («аккаунт не найден»)
и `422` («нет привязанной почты»), а успешный ответ раскрывал email аккаунта —
перечисление аккаунтов и утечка email (телефон → email). Исправление
(`password-reset.service.ts`):

- **Нейтральный ответ**: все исходы (аккаунт найден / не найден / без почты)
  дают один и тот же 201 с одинаковым сообщением; email в тело не попадает.
  Письмо отправляется только реальному аккаунту с почтой.
- **Атомарный consume** токена сброса: `UPDATE ... SET usedAt=now()
  WHERE tokenHash=... AND usedAt IS NULL AND expiresAt > now() RETURNING` —
  конкурентный сброс одного токена выигрывает ровно один раз (раньше был
  race select-then-update: два параллельных запроса могли оба пройти проверку).
- Доказано e2e `password-reset.e2e-spec.ts`: нейтральность ответа (нет email,
  unknown → 201 без писем) и гонка consume (один 201, один 401).
- Остаточный риск (принят): timing-разница между «аккаунт есть» и «нет»
  (отправка письма медленнее) — для демо-проекта достаточна; в проде усилить
  constant-time-ответом + throttle.

## Брутфорс логина (S5, P1)

Перебор пароля на `POST /auth/login` закрывается в три слоя:

- **Per-identifier счётчик неудач** (`src/modules/auth/login-bruteforce.ts`,
  Redis): ключ `login:bruteforce:fail:<email|phone>` (email trim+lower, phone —
  только цифры — регистр/формат не обходят счётчик). 5 неудач за окно 15 мин →
  ключ `login:bruteforce:lock:<identifier>` (TTL 15 мин): все попытки, даже с
  верным паролем, → `429 RATE_LIMITED`. Успешный вход сбрасывает счётчик.
  Счётчик TTL 15 мин — накопление само протухает.
- **Неудача неизвестного identifier тоже считается** (иначе поведение
  «есть/нет аккаунт» различалось бы — оракул перебора). Осознанный
  компромисс per-account lockout: злоумышленник может намеренно заблокировать
  чужой identifier на 15 мин (владелец может подождать или сбросить пароль).
- **Timing-equalization**: неизвестный email/phone (или аккаунт без пароля/
  неактивный) проверяется scrypt по константе `DUMMY_PASSWORD_HASH`
  (`src/common/security/password.ts`) — время ответа совпадает с случаем
  существующего пользователя; ответ и код везде одинаковые (`401`).
- **IP-троттлинг**: `@Throttle 10/мин` на роуте login (Redis-хранилище,
  счётчик per-route+IP) — страхует от распределённого перебора с одних IP.
- Доказано e2e `login-bruteforce.e2e-spec.ts` (T1 lock → 429 даже с верным
  паролем; T2 успех сбрасывает счётчик; T3 11-й логин/мин → 429) и юнит
  `login-bruteforce.spec.ts`, `password.spec.ts` (формат dummy-хеша).
  E2E-инфра: `test/setup/reset-rate-limits.ts` (setupFiles) сбрасывает
  rate-limit счётчики перед каждым e2e-файлом — IP-лимит копился бы между
  файлами (~40 логинов в прогоне) и ронял 429-ками соседние спеки.

## Саморегистрация тенанта (S6, P1)

`POST /auth/register` — публичный роут, создающий tenant + owner-user + схему
БД: тяжёлая операция (DDL + миграции схемы), вектор DoS и «загрязнения»:

- **IP-троттлинг `@Throttle 3/час`** на роуте (Redis-хранилище, счётчик
  per-route+IP): легитимная саморегистрация — редкое событие, 3/час достаточно.
  Троттлер считает все запросы, включая 409 «слаг занят».
- **Компенсационное удаление сироты** (`TenantsService.registerOwner`): при
  сбое `provisionSchema`/`finalizeProvisioning` после INSERT удаляются
  owner-user → tenant → `DROP SCHEMA ... CASCADE` (порядок важен: FK).
  Best-effort — ошибка очистки логируется, но не маскирует исходную ошибку
  провижининга. Повторные попытки больше не оставляют строки в `public.tenants`
  с занятыми slug'ами и мусорные схемы.
- Доказано юнит `tenants.service.spec.ts` (успех без очистки; сбой
  провижининга/дефолтов → удаление user+tenant+DROP SCHEMA; ошибка очистки
  не маскирует исходную; занятый слаг → 409 без мутаций) и e2e
  `tenant-register-throttle.e2e-spec.ts` (T1: 4-я регистрация/час → 429;
  T2: успешная регистрация → 201).

## Рекламные креативы: stored XSS (S7, P1)

`imageUrl`/`ctaUrl` рекламных креативов рендерятся в `href`/`img` на витрине.
`z.string().url()` пропускает `javascript:`/`data:`/`vbscript:` (валидные URL
с точки зрения парсинга) — отравленный креатив исполнил бы скрипт в браузере
жертвы. Меры:

- **Backend**: protocol-refine в `creativeCreateSchema`
  (`src/modules/ads/dto/ads.dto.ts`) — только `http:`/`https:`-протоколы,
  иначе `422 VALIDATION_ERROR`.
- **Frontend** (defense-in-depth): `safeExternalUrl()` (`app/utils/safe-url.ts`)
  в `BannerCreative`/`PopupCreative` — пропускает внутренние relative-маршруты
  (`/path`, mock-кампании) и http/https; `javascript:`/`data:`/protocol-relative
  (`//host`) → ссылка не рендерится; `rel="noopener noreferrer"` на ссылках
  `target="_blank"`.
- Доказано юнит `ads.dto.spec.ts` (backend), `safe-url.spec.ts` +
  `ads-creative-xss.spec.ts` (frontend, рендер компонентов) и e2e
  `platform-ads.e2e-spec.ts` T9 (javascript:/data: → 422; https проходит).

## Курьер: чужие назначения и resync-события (S8, P1)

Роль COURIER имеет доступ к `PATCH /tenant/delivery/:id/status` (легально —
для своих назначений), но проверка владения отсутствовала: курьер мог менять
статус любой доставки точки (и видеть customerName/customerPhone в ответе).
Меры:

- **Ownership статуса**: `updateDeliveryStatus` принимает actor; при роли
  COURIER резолвит курьерский профиль (`couriers.userId`, не удалённый) и
  требует `delivery.courierId === профиль.id` — иначе `403 FORBIDDEN`
  (проверка до валидации переходов статуса).
- **Scope sync:resume** (`/staff`): для COURIER — только события своих
  назначений (`aggregateType='delivery'`, `aggregateId IN`) и связанных
  заказов (`aggregateType='order'`); нет профиля/доставок → пустой scope
  без похода в outbox (`courier-resume-scope.ts`). OWNER/MANAGER/STAFF —
  прежний scope (события тенанта).
- Остаточное (принято): live-рассылка `emitToTenant` в комнату `tenant:{id}`
  остаётся общей для всего персонала — payload'ы событий не содержат
  PII клиента (только id/номера/статусы; телефон/имя/адрес — в REST-контрактах).
- Доказано e2e `courier-delivery.e2e-spec.ts` T5 (чужая доставка → 403
  FORBIDDEN; T3 — своя цепочка статусов по-прежнему 200) и юнит
  `courier-resume-scope.spec.ts` (ветви/пустой scope).

## JWT: алгоритм, issuer/audience, секрет production (S9, P1)

`jwt.verify` вызывался без опций: алгоритм не фиксировался (теоретически
alg-substitution), issuer/audience отсутствовали, а dev-секрет (≥8 символов,
`change-me`-подобные значения) допускался в любом окружении. Меры:

- **`JWT_VERIFY_OPTIONS`** (`src/common/auth/jwt-options.ts`): `algorithms: ['HS256']`,
  `issuer='shawarma-platform-api'`, `audience='shawarma-platform-client'` — единый
  источник для JwtAuthGuard и всех 3 realtime-гейтвеев (`/client`, `/staff`, `/platform`).
- **Sign**: `issuer`/`audience` проставляются в JwtModule (auth + realtime) — токены
  старого формата (без iss/aud) после деплоя невалидны (перелогин; dev-платформа).
- **Fail-fast production** (`validateEnv`): `JWT_ACCESS_SECRET` ≥32 символов и без
  плейсхолдеров (`change-me`/`placeholder`/`your-secret`/`replace-me`/`xxx`).
- Доказано юнит `jwt-auth.guard.spec.ts` (чужой issuer/audience, HS512, чужой
  секрет, старый формат → UNAUTHORIZED; легитимный токен проходит) и e2e
  `jwt-verify.e2e-spec.ts` (T2 чужой issuer → 401, T3 HS512 → 401, T1 легитимный → 200);
  `env.schema.spec.ts` — production-гейт секретa.

## Swagger, CORS-https, trust proxy (S11, P1)

- **Swagger `/api/docs`**: в production по умолчанию ВЫКЛЮЧЕН
  (`resolveSwaggerEnabled`: NODE_ENV=production + `SWAGGER_ENABLED` пусто → выкл;
  явный `true` — осознанный opt-in). Dev/test — включён. API-доки не светятся
  в проде без явного решения оператора.
- **CORS (S11)**: поддомены тенантов `*.${TENANT_DOMAIN_SUFFIX}` в production
  допускаются ТОЛЬКО по `https://` (`http://cafe.shops.example` → отклонён;
  http-поддомен перехватываем/MITM'able). Платформенный домен в whitelist и так
  добавляется как https; dev — любая схема (локальный запуск без TLS).
  Предикат общий с CSRF-guard'ом (cors-origins.ts).
- **trust proxy**: `TRUST_PROXY` (целое hops / `true` / `false`), задаётся express
  через `app.getHttpAdapter().getInstance().set('trust proxy', …)` — только за
  доверенным реверс-прокси; по умолчанию НЕ задаётся. При прямом доступе
  XFF подделывается → обход IP-лимитов (throttler, login brute-force S5).
  Кривое значение — fail-fast при старте (`parseTrustProxy` в validateEnv).
- Доказано юнит: `cors-origins.spec.ts` (prod-поддомен http → отклонён, dev — ОК),
  `env.schema.spec.ts` (resolveSwaggerEnabled, parseTrustProxy, fail-fast).
  main.ts-гейты (Swagger/trust proxy) в e2e не-bootstrapятся (спеки строят app
  вручную) — проверено юнит-логикой хелперов.

## Нормализация email и флуд customer-register (S12, P2)

- **Нормализация на DTO-слое**: `emailField`/`identifierField` (`common/dto/email.ts`) —
  trim + lowercase для всех email-полей auth/tenant-DTO (login, register,
  customer-register, otp-request/verify, profile-update, password-request
  identifier, admin createTenant ownerEmail). Без этого «John@x.com» и «john@x.com» —
  два разных строки при одном ящике: обход занятости email регистром, дробление
  счётчиков rate-limit'ов, ложные 401 при входе.
- **Регистронезависимый поиск**: `UsersRepository.findByEmail` сравнивает через
  `lower()` — легаси-аккаунты в смешанном регистре остаются доступными (вход и
  проверка занятости работают).
- **Уникальность на БД**: partial unique index по `lower(email)`
  (миграция `public/007_email_lower_unique.sql`) — закрывает гонку
  «John@x» vs «john@x» при одновременной регистрации (колонный UNIQUE строки
  с разным регистром не видит). Колонный UNIQUE из 000_init оставлен.
- **Throttle customer-register**: 5/мин на IP (`@Throttle`) — массовая
  регистрация аккаунтов (спам-флуд) закрыта; сообщения 409 («Email уже
  зарегистрирован») не изменились.
- Доказано: юнит `common/dto/email.spec.ts` + `modules/auth/dto/auth.dto.spec.ts`
  (нормализация всех схем, сохранение 422-сообщений); e2e
  `email-normalization.e2e-spec.ts` (T1 хранение lowercase, T2 занятость в другом
  регистре → 409, T3/T4 вход в любом регистре — один аккаунт, T5 profile-update,
  T6 6-я регистрация → 429). Фикстурные регистрации в avatar-upload/profile-update
  e2e: сброс throttle-счётчиков между тестами (лимит 5/мин строгий).

## Агрегированный лимит OTP-перебора (S13, P2)

- **Дыра**: пер-кодовые лимиты (≤5 попыток на код, ≤3 запросов кода/мин на
  identifier) обходятся запросом нового кода — счётчик попыток обнуляется:
  3/мин × 5 = до 900 проверок 6-значного кода в час на один identifier.
- **Решение**: агрегированный счётчик НЕУДАЧНЫХ verify по нормализованному
  identifier в Redis (`modules/auth/otp-verify-limit.ts`, ключ
  `otp:verify-fail:<identifier>`): **15 неудач за час → 429** — проверка идёт
  ДО чтения кода, поэтому новый/валидный код не спасает. Успешная проверка
  сбрасывает счётчик. Per-code лимиты и сообщения сохранены (независимый слой).
- Ключ — `normalizeOtpIdentifier` (email lowercase, телефон без разделителей):
  регистр/формат телефона не дробят счётчик.
- Компромисс (осознанный): злоумышленник может намеренно заблокировать чужой
  identifier на час (как per-account lockout в S5) — владелец ждёт или входит
  паролем.
- Доказано: юнит `otp-verify-limit.spec.ts` (накопление/TTL/лимит/сброс на
  fake-redis); e2e `otp-verify-limit.e2e-spec.ts` (T1 накопление 3 кода × 5 с
  сохранением per-code 429, T2 валидный код после лимита → 429 агрегированно,
  T3 ложных блокировок нет). `otp-entry` e2e (per-code T4) не затронут: 5
  неудач < 15 агрегированных. Счётчик `otp:verify-fail:*` добавлен в
  `test/setup/reset-rate-limits.ts`.

## Скоуп идемпотентности по вызывающему (S14, P2)

- **Дыра**: `Idempotency-Key` интерцептора (`POST /orders`, публичный роут)
  ключевался как `tenant:route:key` — без привязки к вызывающему. Любой
  вызывающий, знающий чужой ключ, получал сохранённый **чужой** ответ (id/состав
  заказа, гостевой токен) при совпадении тела (requestHash), а `409
  IDEMPOTENCY_CONFLICT` зондировал занятость ключа между вызывающими.
- **Решение**: compositeKey += скоуп вызывающего
  (`common/interceptors/idempotency.interceptor.ts`): sha256 заголовка
  `Authorization` (16 hex — сам токен не храним) для авторизованных; общий
  скоуп `anon` для неавторизованных. Чужой replay и оракул занятости ключа между
  вызывающими закрыты; легитимный replay (тот же вызывающий) не изменился.
- **T03 (дополнение)**: скоуп авторизованных — `u:<userId>` из проверенного
  JWT, а не sha256(Authorization). Дыра старого скоупа: silent refresh
  ротировал access-токен → заголовок менялся → скоуп менялся → легитимный
  ретрай с тем же ключом+телом попадал в новый скоуп и создавал ДУБЛЬ заказа
  вместо replay. Резолв: `requestContext.user()` (не-public роуты, guard уже
  проверил токен) → собственная верификация Bearer в интерцепторе (POST
  /orders — @Public, guard его пропускает; S9: строгий HS256 + iss/aud) →
  фолбэк sha256(заголовка) при невалидном/просроченном токене → `anon`.
- **Остаточный риск (осознанный)**: два анонимных вызывающих делят скоуп `anon`
  — replay возможен лишь при знании чужого ключа (≤128 случайных символов,
  uuid-генерация клиентом; угадывание нереалистично).
- **Деплой-артефакт**: строки старого формата ключей недостижимы после
  деплоя — два перехода скоупа (S14: без скоупа → sha256; T03: sha256 →
  userId): in-flight ретрай через границу деплоя может создать дубль заказа
  (редко; TTL ключей 24 ч). См. также `docs/deployment.md` (окно деплоя).
- **Исправлено (подтверждено)**: дыра в сервисной идемпотентности платежей —
  `PaymentsService.createIntent` искал существующий `idempotencyKey` по
  (tenant, key) до проверки владения заказом: чужой ключ возвращал чужой интент.
  Минимальная замена — `assertOrderAccess` (загрузка заказа найденного интента
  + ownership-проверка) ДО возврата, как для обычного, так и для race-пути
  (23505). Покрыто e2e `payments-access.e2e-spec.ts` T3b.
- Доказано: e2e `idempotency-replay.e2e-spec.ts` T5 (два вызывающих, один
  ключ+тело → свои заказы), T6 (анон vs токен → разные заказы), T7 (тот же
  вызывающий → replay сохранён), T8 (T03: refresh между ретраями → тот же
  заказ, не дубль); юнит `idempotency-scope.spec.ts` (стабильность скоупа
  между ротациями токена, фолбэки). T1–T4 (анон-флоу) не изменились.

## Укрепление проверки хешей/токенов (S15, P2)

- **Параметры scrypt из stored-хеша** (`common/security/password.ts`): N/r/p
  разбираются с жёсткими пределами — целые, N∈[2, 2^20] и степень двойки,
  r≤16, p≤4, память 128·N·r ≤ maxmem (64 MiB). Подмененный/битый хеш
  (N=2^30 → гигабайты памяти и секунды CPU; `Number('abc')` → выброс Node)
  даёт `false` (fail-closed) без DoS и без 500. Canonical 32768/8/1 — как
  раньше. Отклонение от формулировки «клампы» в сторону reject вместо clamp:
  зауженные параметры всё равно никогда не совпадут с хешем, поэтому reject
  эквивалентен по безопасности, но не тратит CPU.
- **timingSafeEqual для сравнения sha256-токенов**: хелпер `hexEquals`
  (`common/security/hashing.ts`, timingSafeEqual + защита длин) заменяет `===`
  в 5 местах: просмотр и отмена заказов (`orders.service.ts`), realtime
  order-access (`order-access.service.ts`), просмотр платежа и проверка
  владения (`payments.service.ts` — newly-found тот же класс, исправлен в этом же коммите).
  Семантика результата не изменилась — снят лишь timing-оракл.
- **staff/accept — все активные инвайты** (`staff.service.ts`): раньше поиск
  только по последним 20 по createdAt — при 20+ свежих инвайтов старый
  становился недоступен для принятия; теперь весь активный набор (непотраченные +
  неистёкшие; истёкшие отсекаются в SQL, verify впустую не тратим). Хеш кода
  — sha256 (дёшево), полный скан безопасен. Доказано: e2e staff-flow T4
  (21 инвайт → самый старый принимается).
- **`/health/ready` (операционное решение, код не меняется)**: роут публичный
  (без авторизации), отдаёт доступность postgres/redis (ok/fail) — раскрывает
  лишь статус инфраструктуры, не данные. Оставлен открытым для LB/k8s-проб;
  при нежелании внешней доступности ограничить `/health` реверс-прокси
  (см. docs/deployment.md, секция «Наблюдаемость»).

## Смена и установка пароля (O2)

- `POST /auth/password-change` — только парольные аккаунты: scrypt-verify текущего
  пароля, новый хеш scrypt (min 8 символов); неверный текущий → `401`, гость → `422`.
- `POST /auth/password-set` — только passwordless-гости (`passwordHash == null`):
  апгрейд до парольного аккаунта (`hasPassword=true`), парольный аккаунт → `422`.
- После успеха гасятся **чужие** refresh-семьи пользователя, текущая (из claim
  `familyId` access-токена) остаётся живой — пользователь не вылетает из текущей
  сессии, но все остальные устройства должны войти заново. При отсутствии claim'а
  (старые токены) гасим все семьи.
- Throttle 10/мин на каждый маршрут; аудит `password.changed`/`password.set` с
  `before/after = { hasPassword }` — хеш и открытый пароль в журнал не пишутся.

## Telegram-канал (R1.2a)

- Бесплатный канал вместо SMS: бот grammY long-polling только в worker-процессе;
  без `TELEGRAM_BOT_TOKEN` канал выключен (mock-транспорт, приложение не падает).
- Привязка — подписанная ссылка `https://t.me/<bot>?start=<token>`: payload
  (userId/tenantId/роль/exp/jti) под HMAC-SHA256 на `JWT_ACCESS_SECRET`, TTL 15 мин;
  одноразовость — строка `telegram_link_tokens` (атомарный consume в `/start`).
  Привязать можно только свой аккаунт (JWT обязателен); throttle на выпуск — 5/мин.
- `chatId` хранится в `users.telegram_chat_id` и наружу не отдаётся (status — только boolean).
- Уведомления о заказах идут владельцам/клиенту/курьеру с привязкой; журнал —
  `notification_log` (канал `TELEGRAM`), идемпотентность по `event_id` события outbox.

## Тенант-изоляция (см. multi-tenancy.md)

- Имя схемы только из БД + regex-проверка перед интерполяцией в `search_path`.
- `SET LOCAL` внутри транзакции — настройка не «протекает» между запросами пула.
- Membership-guard: пользователь не может оперировать чужим тенантом → `403 FORBIDDEN`.
- Доступ к тенантовым таблицам — только через `withTenantTx` (арх-тест).
- **Таймауты транзакции (P2)**: внутри `withTenantTx` выставляются
  `statement_timeout = 15s` и `lock_timeout = 5s` (SET LOCAL) — зависший запрос/ожидание лока
  не держит соединение пула вечно; `ROLLBACK` выполняется явно в try/catch,
  соединение возвращается пулу гарантированно (release ровно один раз в finally).
- E2E доказывает изоляцию (9 тестов).

## Фото меню и аватары через StorageProvider (фаза 3 «Файлы в облаке»)

- Фото меню (`POST /admin/menu/uploads`) пишутся через `FilesService`: объект в
  провайдере хранилища + строка реестра `files` в тенантовой схеме (`withTenantTx`).
  `MenuUploadService` (диск напрямую) удалён; ответ uploads — запись реестра
  (superset старого `{url}` — `data.url` сохранён).
- `imageId` товара (uuid) резолвится в `imageUrl` **в той же транзакции**, что и
  запись товара (атомарность ссылки): файл жив, принадлежит тенанту, не удалён —
  иначе `422 VALIDATION_ERROR {imageId}`. Ссылка на чужой/удалённый файл
  недопустима — тенант-изоляция ссылок на картинки (запрет «проноса» между тенантами).
- Аватары: стабильный ключ `avatars/<userId>.<ext>` через `StorageProvider`, БЕЗ
  тенантового префикса и БЕЗ строки реестра. Обоснование отклонения от спеки
  (`tenant-<tid>/avatar/<userId>.<ext>`): `public.users.tenantId` nullable
  (CHECK-ограничение разрешает NULL только SUPER_ADMIN — у SUPER_ADMIN тенанта нет),
  фиксированный слот перезаписывается при смене формата (конфликт с unique-ключом
  реестра), нулевой churn URL/e2e. Удаление файла СТАРОГО расширения — best-effort
  (провайдер идемпотентен: ENOENT/отсутствие в S3 = успех).
- Физическое удаление объектов из провайдера для реестровых файлов — асинхронно:
  outbox-событие `file.deleted` → cleanup-воркер (см. `docs/jobs-outbox.md`).

## Защита имени клиента (P3, 4.2)

Имя клиента по телефону фиксируется **только при первой записи**
(`INSERT ... ON CONFLICT DO NOTHING` + SELECT — race-safe через unique-индекс на телефон в
тенанте). Повторный заказ с тем же телефоном имя НЕ переписывает (нормализация телефона —
`normalizeCustomerPhone`); в ответах всегда отдаётся сохранённое (первое) имя.

## Гостевой вход: защита от захвата аккаунта (A1/A2, P0; закрыт OTP — R1.2b)

- **R1.2b:** вход по одному знанию телефона закрыт полностью: `POST /auth/customer-entry`
  отвечает `410 GONE`. Гостевой вход — только после одноразового OTP-кода
  (`POST /auth/otp-request` → `POST /auth/otp-verify`, см. ниже): владение
  телефоном/email доказывается кодом, а не знанием номера.
- OTP: код 6 цифр, в БД только `sha256(salt:code)` (`otp_codes`), TTL 5 мин,
  попыток ≤5 (дальше `429`), запрос — ≤3/мин на identifier (+ IP-throttle);
  успешная проверка — атомарный consume (повтор кода → `422`). Канал: Telegram
  привязанному аккаунту, иначе email; код в ответе — только mock/dev окружения.
- **S1 — защита от подмены email (P0)**: у СУЩЕСТВУЮЩЕГО аккаунта код уходит
  исключительно на его каналы (привязанный Telegram, иначе email аккаунта);
  `email` из запроса игнорируется — иначе атакующий отправлял бы код себе и
  угонял passwordless-аккаунт жертвы, зная лишь телефон. Явный email в
  `otp-request`/`otp-verify` учитывается ТОЛЬКО для нового гостя (аккаунт не
  найден). Нет каналов у существующего аккаунта → `422`, ничего не отправляется.
  Доказано e2e T7–T9 (`otp-entry.e2e-spec.ts`).
- После валидного кода: парольный аккаунт → `401` (вход с паролем), существующий
  гость → токены (карточка append-only, A2), новый телефон/email → создание CUSTOMER.
- Исторически (A1 до R1.2b): `customer-entry` выдавал токены только новому телефону,
  парольный → 401, гостевой → 409; эта схема superseded OTP-потоком выше.
- Карточка клиента (`customers`) — **append-only** по имени/email: upsert заполняет
  только ПУСТЫЕ поля (`COALESCE`), существующие не затираются ничем (включая
  `email = null`). Подмена email карточки через entry/register невозможна —
  email карточки является доказательством владения заказами в realtime (A3).
  Единственное исключение — явное редактирование собственного профиля
  (`PATCH /auth/me`, B2, см. ниже): это единственный легальный путь перезаписи
  полей карточки; заказный поток (entry/register/order) остаётся append-only.
- `order:subscribe` по email-proof — только для аккаунтов С паролем (claim
  `emailVerified` в access-JWT); passwordless-гость подписывается лишь по `orderToken`.

## Редактирование собственного профиля (B1/B2, PATCH /auth/me)

- **Белый список полей**: name/email/phone; role/tenantId/passwordHash/isActive не
  принимаются вовсе (zod strip + payload из именованных полей) — повышение роли или
  смена тенанта через профиль невозможны.
- **Гейт пароля**: смена email/phone у аккаунта С паролем требует `currentPassword`
  (scrypt-verify, константное время); отсутствует/неверный → `401 UNAUTHORIZED`.
  Ущерб от украденного access-токена ограничен: заменить email/phone жертвы и
  восстановить доступ через почту нельзя без её пароля. Passwordless-гость меняет
  поля без пароля (у него нет пароля); смена только name — без пароля у всех.
- **Уникальность**: email/phone глобальны (public.users); занятость чужим id →
  `409 CONFLICT` с `details.field`. Enumerация чужих email/phone через этот маршрут
  практически невозможна: требуется валидный access-токен, а ответ на собственный
  профиль занятость чужих идентификаторов раскрывает лишь по явно заданному значению.
- **Throttle**: 10 запросов/мин на IP на эндпоинт (переопределение `default`-throttler'а
  через `@Throttle`) — защита от флуда/перебора currentPassword (сам перебор упирается
  в 401).
- **Аудит**: событие `profile.updated` (before/after без хеша/пароля) в `public.audit_logs`.
- **Карточка клиента (B2)**: для CUSTOMER карточка `customers` синхронизируется
  В ТОЙ ЖЕ транзакции, что и `public.users` (атомарность: конфликт/ошибка —
  rollback всего). Карточка ищется по `(tenantId, СТАРЫЙ телефон)`; перенос на
  новый phone сохраняет счётчики истории (`ordersCount`/`totalSpentKopecks`/
  `lastOrderAt`/`addresses`); легаси (карточки нет) — создание с нулевыми
  счётчиками. Новый phone, занятый карточкой в тенанте → `409 CONFLICT`
  (`details.field='phone'`), мутации не выполняются. Перезапись name/email
  карточки здесь — единственный легальный путь (append-only A2 сохраняется для
  заказного потока); перезапись возможна только для СОБСТВЕННОЙ карточки
  (ключ — телефон самого пользователя), чужие карточки недостижимы: phone
  уникален глобально в public.users.

## HTTP-слой

- **helmet** — стандартные заголовки безопасности.
- **CORS**: whitelist по домену платформы + суффиксу тенантов + `CORS_EXTRA_ORIGINS`; credentials.
- **Throttler** (`@nestjs/throttler`, Redis storage): глобальный лимит; `429 RATE_LIMITED`.
- **Timeout-interceptor**: запросы с жёстким дедлайном → `504 TIMEOUT`.
- **Idempotency-Key** на критичных POST (заказы) — защита от двойных списаний/дублей
  (P2, точная семантика — см. `api-contract.md` «Идемпотентность»): replay сохранённого
  ответа при том же теле, `409 IDEMPOTENCY_CONFLICT` при другом теле, `409 CONFLICT` для
  параллельного дубля «в процессе», освобождение ключа при ошибке хендлера (ретрай
  повторяет исходную ошибку, а не получает конфликт).
- rawBody сохраняется для верификации HMAC вебхуков (подпись по байтам, не по ресериализованному JSON).

## Платежи (S2, P0)

- **Fail-fast конфигурации (production)**: `validateEnv` падает при старте, если в
  production `MOCK_PAYMENTS=true` («оплата без провайдера») или
  `PAYMENTS_WEBHOOK_SECRET` — дефолт/слабый (`dev-secret`, <16 символов). Дефолты
  в development/test сохранены для удобства.
- **Ownership-proof `POST /payments`**: JWT опционален; гость создаёт интент
  ТОЛЬКО по своему заказу — `?token=` (customerAccessToken заказа, sha256-сверка,
  тот же паттерн что у `GET /orders/:id`). Без доказательства или с чужим токеном —
  `403 FORBIDDEN` (раньше аноним создавал интенты по перебору orderId).
- **IDOR `GET /payments/:id`**: персонал (JWT) — любой платёж тенанта; гость —
  только по `?token=` заказа этого платежа; платёж без заказа гостю недоступен.
- **Race идемпотентности**: unique partial-индекс `(tenant_id, idempotency_key)`
  WHERE NOT NULL (миграция 010) + обработка 23505 — два конкурентных запроса с
  одинаковым ключом получают ОДИН интент, дубли исключены.
- Доказано e2e `payments-access.e2e-spec.ts` (T1–T4) и юнит `env.schema.spec.ts`.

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

## Известные ограничения

- **Нет верификации телефона (OTP)** — реальная SMS-верификация отдельная задача
  (сейчас только MockSmsChannel). Возможна преднамеренная регистрация чужого
  СВОБОДНОГО телефона (**phone squatting**) через `customer-entry`: атакующий
  занимает телефон жертвы до её регистрации. Последствия ограничены: регистрация
  жертвы с этим телефоном блокируется (409), но **доступа к её заказам это НЕ
  даёт** — email-proof в realtime требует парольного аккаунта (`emailVerified`,
  A3), карточка клиента append-only (A2), чужой заказ защищён `orderToken`.
  Ущерб — блокировка регистрации, не компрометация аккаунта.
- **Идентичность гостя по неподтверждённому телефону (принятый риск MVP, T11)**:
  в заказном потоке карточка клиента сопоставляется по телефону
  (`normalizeCustomerPhone`, unique-индекс в тенанте) БЕЗ доказательства
  владения телефоном — OTP требуется только для входа (`otp-request`/
  `otp-verify`), а не для оформления заказа. Знающий чужой телефон может
  оформить заказ «от карточки» владельца; имя при этом НЕ подменяется
  (фиксируется при первой записи — раздел 4.2). Последствия ограничены тем
  же барьером, что и phone squatting выше: карточка append-only (A2), доступ
  к чужим заказам только по `orderToken`/email-proof (A3). Поведение
  сознательно НЕ меняется (объём MVP); полная верификация телефона в
  заказном потоке — отдельная задача.