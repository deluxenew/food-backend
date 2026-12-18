# Синхронизация контрактов frontend ↔ backend (Раздел 6)

Назначение — единая таблица surfaces, от которых зависит frontend, с указанием источника
правды и текущего статуса сверки. Публичные REST-маршруты **не переименовываются**;
изменение контракта = правка документации ЗДЕСЬ + в `api-contract.md` (backend) /
`api-contracts.md` (frontend) + e2e-покрытие.

## Таблица 6.1 — поверхности контракта

| # | Область | Backend (источник правды) | Frontend (потребитель) | Статус |
|---|---|---|---|---|
| 1 | Конверты: успех `data`, ошибка `error.{code,message}` | `api-contract.md` «Общие правила» | `app/services/api/http.ts` | синхронизировано |
| 2 | Auth: login/register/refresh/logout/me | `api-contract.md` «Auth» | `endpoints/auth.ts` | синхронизировано; logout у backend — **201 с пустым телом** (frontend-док приведён к 201) |
| 3 | Гость: `POST /auth/customer-entry` (?tenant=slug, телефон+имя) и `POST /auth/customer-register` (пароль) | `auth.controller.ts` | `endpoints/auth.ts` | оба маршрута существуют на backend; frontend использует customer-register |
| 4 | Сброс пароля: `password-request` / `password-reset` | `api-contract.md` (обновлён) | `endpoints/auth.ts` | синхронизировано; e2e password-reset (3 теста) |
| 5 | Идемпотентность `POST /orders` | `api-contract.md` «Идемпотентность» (P2) | `endpoints/orders.ts` | синхронизировано: replay/конфликт/освобождение ключа — см. раздел ниже |
| 6 | Оптимистичная блокировка заказов (`version`) | `api-contract.md` «Заказы»; `409 ORDER_VERSION_CONFLICT` | `endpoints/orders.ts` | синхронизировано |
| 7 | Гостевой просмотр заказа (`?token=customerAccessToken`) | `api-contract.md`; order-access | `endpoints/orders.ts` (ретрай с localStorage-токеном) | синхронизировано |
| 8 | Рабочие часы точки (422 вне часов) | `api-contract.md` «Заказы»; `working-hours.ts` | — (новый код ошибки) | backend- сторона готова; frontend отображает `ORDER_NOT_AVAILABLE` |
| 9 | Защита имени клиента (повторный заказ не переписывает имя) | `customer-name.ts` (4.2) | — | backend- сторона; контракта наружу нет (имя в ответе = сохранённое) |
| 10 | Очередь: `GET /tenant/queue`, продвигание станций; READY после кухни | `api-contract.md` «Очередь»; `queue.service.ts` (P1) | `endpoints/queue.ts` | синхронизировано |
| 11 | Realtime-события и heartbeat `{seq}`/`{seq}`-ack | `realtime.md` (P0/P3) | `stores/realtime.ts` + `plugins/realtime.client.ts` | синхронизировано: socket-слой (этап 2), consumers — трекинг заказа, очередь кухни, новые заказы (этап 3) |
| 12 | Деньги: строки «250.00» (копейки bigint внутри) | `api-contract.md` «Деньги» | money-утилиты frontend | синхронизировано |
| 13 | Роли и доступ (`STAFF_ROLES`, CUSTOMER, SUPER_ADMIN) | `api-contract.md` «Роли» | RBAC frontend (`docs/rbac.md`) | синхронизировано |
| 14 | План-фичи: `402 PLAN_FEATURE_REQUIRED` | `api-contract.md` «План-фичи» | гейты frontend | синхронизировано |
| 15 | Resync после разрыва: `sync:resume` | `realtime.md` | курсор sequence в `stores/realtime.ts` (localStorage) | синхронизировано: live-пayload'ы несут `sequence`, resume после реконнекта; scope у `/client` — только подписанные заказы (проекция) |
| 16 | Платформенный список: статистика 30d (`ordersCount30d`, `revenue30d`) | `api-contract.md` «Платформа — /platform/tenants» | `mappers.ts` (`mapTenantSummary`) | синхронизировано: backend отдаёт живую агрегацию, frontend маппит (revenue — строка рублей → копейки) |
| 17 | Админ-меню: полный CRUD категорий/товаров/модификаторов/опций + `POST /admin/menu/uploads` (фото) | `api-contract.md` «Админ-меню»; `menu.controller.ts`, `menu-upload.service.ts` | `endpoints/menu.ts` (admin-функции) | синхронизировано: 409 на дубль slug (`details.slug`), 409 на удаление категории с товарами (`details.productsCount`), soft-delete товара/категории `{data:{id,deleted:true}}`, PATCH/DELETE модификаторов и опций, uploads 201/413/415 (+magic-bytes mismatch → 415); **единый контракт мутаций модификаторов/опций — агрегат `{...modifier, options[]}`**; PATCH maxSelect ниже числа дефолтов → 422 `{modifierId, maxSelect, defaults}`; e2e admin-menu |
| 18 | Иконки категорий/товаров: `icon` (`set:name` ≤64, iconify) в публичном `/menu` и сырых строках admin-CRUD; patch-семантика: отсутствует — не менять, `null` — очистить, строка — установить; невалидный формат → 422 | `api-contract.md` «Меню»/«Админ-меню»; `dto/menu.dto.ts` (`iconSchema`) | витрина (плитки иконок) и админ-меню (IconPicker); offline-подмножество iconify | синхронизировано: backend seed раздаёт `fluent-emoji:*` демо-иконки идемпотентно (только пустые `icon`); e2e admin-menu (icon-блок); frontend готов (A4–A8): offline-подмножество `app/assets/icons` (`npm run icons:subset`), IconPicker в формах, рендер витрины без api.iconify.design |
| 19 | Профиль: `PATCH /auth/me` (B1) — name/email/phone (белый список), `currentPassword`-гейт при смене email/phone (401), уникальность глобальная (409 `details.field`), пустое тело 422; UserResponse содержит `hasPassword` (login/register/me/patch); throttle 10/мин | `api-contract.md` «Профиль»; `security.md` «Редактирование собственного профиля» | страница `/client/profile` (B5), экшены updateProfile/refreshUser (B4), контракт + mock-паритет (B3) | синхронизировано: backend e2e profile-update (6 тестов, CUSTOMER-токен); frontend e2e profile-edit (5 тестов), unit profile-validation (14 тестов); mock `authRepository.updateProfile` повторяет правила (409/401/422, cookie-сессия) |
| 20 | Синхронизация карточки (B2): `PATCH /auth/me` для CUSTOMER атомарно (одна транзакция с public.users) синхронизирует карточку `customers` — поиск по СТАРОМУ телефону, перенос на новый phone с сохранением счётчиков истории, легаси → создание с нулевыми счётчиками; новый phone занят карточкой в тенанте → 409 `details.field='phone'`, мутаций нет; явное редактирование профиля — единственный легальный путь перезаписи полей карточки (заказный поток — append-only, A2) | `api-contract.md` «Профиль»; `security.md` «Редактирование собственного профиля» | — (форма ответа frontend не меняется) | backend-сторона готова: e2e profile-card-sync (3 теста); frontend — изменений не требует |
| 21 | Домен `Category`: поле `imageUrl` **удалено** — мёртвое поле, backend его никогда не отдавал (колонки `image_url` в tenant-схеме нет); у `Product.imageUrl` (фото, `/admin/menu/uploads`) всё сохранено | frontend `docs/api-contracts.md` «Меню»; backend `schema/tenant/categories.ts` | `types/domains/menu.ts` (Category без imageUrl), `mappers.ts`, mock-репозитории | синхронизировано: домен/мапперы/mock поля не несут; Product.imageUrl не тронут |
| 22 | Аватар (O1): `POST /auth/avatar` (auth, любая роль) — multipart `file`, та же валидация, что у фото меню (jpeg/png/webp ≤5 МБ, magic bytes; 422/413/415), хранение `/uploads/avatars/<userId>.<ext>` (статика вне `/api`, CORP cross-origin), перезапись слота + удаление файла старого расширения; ответ `201 {data:{user}}`; UserResponse несёт `avatarUrl: string \| null` (login/register/me/patch/avatar); throttle 10/мин; аудит `avatar.updated` | `api-contract.md` «Аватар»; `auth.controller.ts` (POST /auth/avatar), `avatar-upload.service.ts` | страница `/client/profile` (загрузка в режиме редактирования, AppIcon-fallback по инициалам), `authApi.uploadAvatar` + mock-паритет, `mapAuthUser.avatarUrl` | синхронизировано: frontend `4117414`, backend `f1f9ed7` |
| 23 | Пароли (O2): `POST /auth/password-change` `{currentPassword,newPassword}` (только парольные, scrypt-verify + scrypt-hash, min 8) и `POST /auth/password-set` `{newPassword}` (только `passwordHash == null`, `hasPassword` false → true); 401 на неверный current, 422 на неподходящий тип аккаунта и короткий пароль; после успеха `TokensService.revokeOtherFamilies` гасит чужие refresh-семьи, текущая жива (familyId в access-JWT; старые токены — фолбэк «все сессии»); throttle 10/мин; аудит `password.changed`/`password.set` (только hasPassword); ответы `201 {data:{user}}` | `api-contract.md` «Пароли»; `security.md` «Смена и установка пароля»; `auth.controller.ts`, `auth.service.ts`, `tokens.service.ts` | `/client/profile` секция «Безопасность»: смена/установка пароля, валидация min 8, маппинг 401/422, тосты, `refreshUser` после успеха; `authApi` + mock-паритет (hasPassword переключается) | синхронизировано: backend `8ac1eeb`, frontend `a40f590` |
| 24 | Расширенный поиск иконок (O3, frontend-only): тумблер в админ-`IconPicker` виден только при `isMockMode() === false`; `GET https://api.iconify.design/search?query=…&prefixes=fluent-emoji,fluent-emoji-flat,noto&limit=64` (debounce 300 мс, отмена через AbortController), превью SVG в `<img>`; витрина рендерит только офлайн-subset + `DEFAULT_ICON`; имя вне subset сохраняется с предупреждением и советом добавить в `scripts/build-icons.mjs` | frontend `IconPicker.vue`, `utils/iconify-api.ts`, `composables/useIconifySearch.ts`; backend не затронут | синхронизировано: frontend `1859e6d` |
| 25 | Исправления аудита (F1–F4): сид лечит демо-каталог и синхронизирует `order_number_seq` с MAX(order_number) (самовосстановление в `nextOrderNumber`); ручная смена/установка пароля гасит прежние reset-токены и возвращает свежий `accessToken` (актуальный `emailVerified`); `revokeOtherFamilies` при неактивной текущей семье гасит все сессии | `seed.ts`, `orders.service.ts` (`nextOrderNumber`), `auth.service.ts`, `users.repository.ts` (`clearPasswordResetTokens`), `tokens.service.ts` | frontend consumer: persist свежего accessToken после смены/установки; mock-паритет reset-токенов | backend-сторона готова: unit (17 O2+), e2e password-change (6 тестов), heal-сид (полный e2e зелёный); frontend — consumer готов: `6c010ae` | синхронизировано: backend `c3dbc75`, frontend `6c010ae` |
| 28 | OTP-вход клиента (R1.2b): `POST /auth/otp-request {identifier, tenant?, email?}` → канал telegram (привязанному аккаунту) иначе email, код 6 цифр `sha256(salt:code)` в `otp_codes`, TTL 5 мин, ≤3/мин на identifier, код в ответе только mock/dev → `201 {channel, expiresAt}`; `POST /auth/otp-verify {identifier, code, tenant?, name?, email?}` → неверный 401, истёк/использован 422, попыток ≥5 → 429, атомарный consume → токены CUSTOMER (`completeOtpCustomer`: парольный → 401, гость → токены, новый → создание+карточка append-only); `POST /auth/customer-entry` → **`410 GONE`** | `api-contract.md` «Авторизация»/auth-таблица; `security.md` «Гостевой вход» (A1 закрыт OTP); `auth.controller.ts`, `otp.service.ts`, `otp-code.ts`, миграция public `004_otp_codes.sql` | UI OTP-флоу в checkout/логине + mock-паритет (R1.2c) | backend-сторона готова: unit otp-code (5), e2e otp-entry (6), легаси-спеки переведены на OTP; frontend — consumer готов: `28ec687` | синхронизировано: backend `ec18ef7`, frontend `28ec687` |
| 26 | Курьерский контракт (R1.1a): `GET /courier/delivery` аддитивно несёт `deliveryId`, `customerName/Phone`, `amount`, `tariff`, `createdAt`, `deliveryAddressText`/`lat`/`lon` (+ сохранены `id`/`fee`); `GET /courier/delivery/:id` — деталь владельца-курьера (+`history` по таймстампам, чужая → 404); `GET /courier/earnings?from&to` — агрегат DELIVERED за период `{deliveriesCount,totalTariff,totalTips:"0.00",total,period}` (деньги строками); фича-гейт `delivery` на всём `/courier`; сид: демо-курьер `courier@demo.local` привязан к tenant-профилю, ≥2 назначенные доставки | `api-contract.md` «Курьер»; `delivery.controller.ts`, `delivery.service.ts`, `dto/delivery.dto.ts`, `seed.ts` | курьерский PWA-кабинет (R1.1b): роль courier, лента/деталь/earnings, accept/status | backend-сторона готова: unit delivery.service (6), e2e courier-delivery (4); frontend — consumer готов: `3a2cb6e` (backend-фикс ленты WAITING — `614a776`) | синхронизировано: backend `bfaef84`+`614a776`, frontend `3a2cb6e` |
| 27 | Telegram-канал (R1.2a): `POST /notifications/telegram/link` (auth, throttle 5/мин) → подписанная HMAC-ссылка `t.me/<bot>?start=<token>` (TTL 15 мин, одноразовая — строка `telegram_link_tokens`); `GET /notifications/telegram/status` → `{linked}`; `DELETE /notifications/telegram/link` — отвязка; бот grammY long-polling только в worker (`/start` сохраняет `users.telegram_chat_id`, наружу не отдаётся); outbox-процессор `order.created/status_changed` → владельцы/клиент/курьер с привязкой, журнал `notification_log` (канал TELEGRAM, `event_id` идемпотентность), retry редрайном диспетчера; без `TELEGRAM_BOT_TOKEN` — mock/no-op (`TELEGRAM_TRANSPORT=auto\|mock\|real`) | `api-contract.md` «Уведомления»; `security.md` «Telegram-канал»; `jobs-outbox.md`; `telegram.service.ts`, `telegram-link-token.ts`, `channels/telegram.transport.ts`, `telegram-bot.ts`, миграция public `003_telegram.sql` | UI привязки в профиле/настройках + OTP-флоу (R1.2b/c) | backend-сторона готова: unit telegram-link-token (6), e2e telegram-link (3); frontend — consumer готов: `28ec687` | синхронизировано: backend `7657769`, frontend `28ec687` |

## Идемпотентность `POST /orders` (P2, точная семантика)

`Idempotency-Key` (≤128 символов) обязателен. Ключ связывается с хэшем тела запроса:

| Сценарий | Ответ |
|---|---|
| Первый запрос | 201, тело создаётся хендлером, ответ сохраняется |
| Повтор: тот же ключ + то же тело | **replay**: исходный статус и тело (тот же `orderId`, `customerAccessToken`); хендлер не выполняется |
| Повтор: тот же ключ + другое тело | `409 IDEMPOTENCY_CONFLICT` |
| Параллельный дубль (первый ещё в процессе) | `409 CONFLICT` «уже обрабатывается»; после завершения — replay исходного ответа |
| Ошибка хендлера (например, 422 `ORDER_NOT_AVAILABLE`) | ключ **освобождается**: ретрай с тем же ключом+телом повторяет исходную ошибку, а не получает 409 |

Frontend обязан: генерировать ключ на попытку отправки (не на кнопку — один ключ на
повторные клики до изменения тела), ретраить при 4xx хендлера тем же ключом, при
`409 CONFLICT` — повторить запрос после короткой задержки (получит replay).

## Realtime (кратко; полностью — `realtime.md`)

- `/client`: handshake `{ tenantSlug, orderId?, orderToken? }` или CUSTOMER-JWT;
  комната только `order:{orderId}` (подписка с proof владения: `order:subscribe {orderId, token}` → ack `{ok}`/`{ok:false,code:'FORBIDDEN'}`).
- `/staff`: staff-JWT; полный payload событий тенанта.
- Heartbeat: `hb:ping {seq, t}` каждые 15 с; ответ `hb:ack {seq}` **обязателен** (seq последнего пинга); 2 пропуска → `error:heartbeat` + disconnect.
- `sync:resume {sequence}` → `sync:events {events[]}` (лимит 200); после реконнекта — с последним виденным sequence.
- Очередь для гостя: `queue.updated` раскладывается в `order:queue_position {orderId, position, eta}`.
- Payload `/client` — проекция (без `customerId`); неизвестные типы отбрасываются.

## Refresh-ротация (P1, для frontend-обработки ошибок)

| Исход | Ответ | Действие frontend |
|---|---|---|
| Успех (ротация) | 201, новая пара | заменить токены |
| Токен уже отозван и заменён (race-проигравший) | `401 TOKEN_INVALID` | тихий ретрай одного раза (параллельные запросы), иначе logout |
| Повторное использование отозванного (reuse) | `401 TOKEN_REUSED` + отзыв всей семьи | полный logout → login |

## Процесс изменений

1. Изменение контракта → правка `docs/api-contract.md` + этой таблицы (+ frontend-док).
2. New e2e-файл на поведение (имена фиксированы: realtime-isolation, queue-ready,
   refresh-race, idempotency-replay).
3. Публичные маршруты не переименовываем — только расширения с обратной совместимостью.