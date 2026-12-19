# Корпус промтов агента (R0 + R1, 19 задач)

Формат для `scripts/setup-opencode.mjs`: заголовок `## Промт <ID> — <заголовок>`,
за ним один fenced-блок с телом (`text`). R2/R3 будут добавлены следующим пакетом.

## Промт R0.1 — Починить production-сборку и зелёный CI (food)

```text
Задача R0.1 (критично). Репозиторий: food. CI красный с b253f9f (A4): падает npm run build
(exit 1, ~7 с) при зелёных lint/typecheck/unit. Последний зелёный — f660d7d (A3).

Сделай:
1. Воспроизведи: npm ci && npm run build. Зафиксируй точный текст ошибки.
2. Диагностируй (гипотезы): @iconify/vue v5 в SSR-сборке Nuxt 4; импорт 1.6 МБ
   food-icons.json в app/plugins/icons.ts; PWA-прекэш крупного ассета.
   Сравни git diff f660d7d..b253f9f -- package.json nuxt.config.* app/plugins.
3. Минимальный фикс: иконки обязаны остаться офлайн (e2e icons-offline зелёный).
   Причину фикса прокомментируй в конфиге.
4. Все гейты P0 v2 + ссылка на зелёный CI. Обнови docs заметкой о причине.
Отчёт: исходная ошибка, причина, файлы, вывод гейтов, ссылка CI.
```

## Промт R0.2 — CI backend: checks + e2e с postgres/redis (food-backend)

```text
Задача R0.2. Репозиторий: food-backend. CI отсутствует — добавь.
1. .github/workflows/ci.yml: ubuntu-latest, Node 24, npm ci.
   job checks: lint → typecheck → unit → arch (без инфраструктуры).
2. job e2e: services postgres:16 + redis:7, env из docs/deployment.md,
   db:migrate + seed, затем e2e-скрипт из package.json.
3. Никаких платных сервисов. Локально прогони команды обоих job; после push —
   ссылка на зелёный прогон. Если e2e локально невозможен — честно «не проверено»,
   но CI должен стать зелёным.
Отчёт по P0 v2.
```

## Промт R0.3 — Refresh в httpOnly cookie через Nitro-прокси (food)

```text
Задача R0.3. Репозиторий: food. Закрой TODO #3: refresh-токен не должен быть доступен JS.
Дизайн (адаптируй после чтения services/api/cookies.ts, http.ts, stores/auth.ts):
1. Nitro server-routes /api/session/{login,register,customer-register,refresh,logout}:
   проксируют в backend, refreshToken кладут в httpOnly cookie (SameSite=Lax, Secure в prod,
   path=/api/session), клиенту возвращают {accessToken,user,expiresAt} БЕЗ refresh.
2. JS-cookie сессии хранит только user+access (TTL 15 мин). SSR читает access как раньше.
3. refresh/logout ходят через Nitro (same-origin, без CORS-креденшелов).
4. Mock-режим: поведение не меняется (паритет), но refresh в JS-cookie больше нет.
5. Тесты: unit cookies/session, существующий e2e session-expiry зелёный; новый e2e —
   refresh после перезагрузки страницы работает без refresh в JS-cookie.
Гейты P0 v2 + зелёный CI. В docs/security заметка: остаточный риск access-cookie 15 мин.
```

## Промт R0.4 — Tenant-безопасный SW-кэш меню (food)

```text
Задача R0.4. Репозиторий: food. README явно выделяет это как отдельную задачу.
1. Переведи PWA на injectManifest + кастомный SW: runtime-кэш GET /menu с ключом
   по X-Tenant-Slug (cacheKeyWillBeUsed), TTL и лимит записей; навигационный fallback
   не включать (SSR).
2. Офлайн: уже загруженные шеллы + статика + меню своего тенанта; чужой тенант
   из кэша НЕ отдаётся.
3. e2e: два тенанта → переключение → offline → корректное меню каждого;
   icons-offline остаётся зелёным.
Гейты P0 v2 + зелёный CI. docs: обнови секцию офлайна в README/docs.
```

## Промт R0.5 — e2e в CI (food)

```text
Задача R0.5. Репозиторий: food. Добавь e2e в CI (mock-режим, без backend).
1. Отдельный job: npx playwright install chromium, npm run test:e2e
   (NUXT_PUBLIC_ENABLE_MOCKS=true, webServer.reuseExistingServer).
2. Параллельность умеренная (воркеры 2–4) против гонок гидрации; retry-клик паттерн
   уже есть в спеках — не ослабляй ассерты.
3. После push — зелёный прогон checks+e2e. Если флаки — чини причину, не отключай тесты.
Гейты P0 v2. Отчёт: ссылка CI, число тестов.
```

## Промт R1.1a — Курьерский контракт (backend)

```text
Задача R1.1a. Репозиторий: food-backend. Курьерский UI sắp tới — подготовь контракт.
1. Аудит /courier/delivery и /courier/delivery/:id/accept: в ленте должны быть
   адрес/телефон/имя клиента/сумма/статус/координаты (если есть). Чего нет — добавь
   аддитивно, без слома контракта.
2. GET /courier/earnings?from&to: агрегат завершённых доставок (сумма тарифов),
   роль COURIER, tenant-scoped. Чаевые — позже (поле totalTips=0 пока).
3. Seed: демо-курьер (роль COURIER) с назначенными доставками; идемпотентно.
4. Docs api-contract.md + frontend-contract-sync.md; unit/e2e (агрегат, RBAC).
Гейты P0 v2 + зелёный CI (R0.2).
```

## Промт R1.1b — Курьерский кабинет (food)

```text
Задача R1.1b. Репозиторий: food. Backend R1.1a готов.
1. Pages /courier/login, /courier (лента), /courier/delivery/[id]; layout courier;
   middleware RBAC (роль courier), редиректы как в client/admin.
2. Лента: карточки (адрес, сумма, статус, телефон tel:-ссылка), accept,
   смена статуса по цепочке backend; realtime-обновление через существующий socket-слой.
3. Блок «Заработок» за период (GET /courier/earnings).
4. Mock-паритет: courierRepository + демо-курьер; store courier; endpoints/courier.ts.
5. e2e courier-flow: логин → accept → смена статуса → заработок; существующие не ломать.
Гейты P0 v2 + зелёный CI. UI на существующих токенах, PWA-шелл.
```

## Промт R1.2a — Telegram-канал (backend)

```text
Задача R1.2a. Репозиторий: food-backend. Бесплатный канал уведомлений.
1. Зависимость grammY (MIT). Бот в worker-процессе (long-polling; webhook не требуется).
   env TELEGRAM_BOT_TOKEN опционален: без него канал выключен (не ронять приложение).
2. Привязка: signed deep-link start=<token> (TTL 15 мин) → chatId сохраняется
   в tenant settings (owner) / users (клиент). Эндпоинты: POST /notifications/telegram/link
   (auth) → ссылка; отвязка DELETE.
3. Outbox-процессор telegram: новый заказ/смена статуса → владельцу тенанта;
   клиенту — по желанию (настройка). Notification_log + retry/backoff.
4. Mock-транспорт для тестов (не ходить в Telegram в CI). Docs notifications/security.
Гейты P0 v2 + зелёный CI.
```

## Промт R1.2b — OTP telegram/email (backend)

```text
Задача R1.2b. Репозиторий: food-backend. Закрой TODO в customerEntry.
1. Таблица otp_codes (public): phone/email, codeHash (scrypt/sha256+salt), канал,
   TTL 5 мин, попытки ≤5, throttle.
2. POST /auth/otp-request {phone|email, tenant?} → отправка кода (telegram если привязан,
   иначе email через nodemailer); POST /auth/otp-verify {identifier, code, tenant}
   → токены CUSTOMER (создание гостя как в customerEntry, но ТОЛЬКО после кода).
3. Старый customer-entry: оставь как deprecated (410/403 по конфигу) — захват аккаунта
   по знанию телефона недопустим (A1). Docs security.md обнови.
4. Unit/e2e: истёкший/неверный код, лимит попыток, занятый парольный телефон → 401/409.
Гейты P0 v2 + зелёный CI.
```

## Промт R1.2c — UI канала и OTP (food)

```text
Задача R1.2c. Репозиторий: food. Backend R1.2a/b готов.
1. admin/settings: блок Telegram (статус привязки, кнопка получить ссылку, отвязка).
2. client/profile: привязка Telegram (ссылка/QR без платных сервисов).
3. OTP-флоу: checkout-гость и /client/login — шаг «код из Telegram/email»
   (otp-request → otp-verify), таймер повторной отправки, ошибки 422/401/429 в поля.
4. Mock-паритет: код возвращается в ответе otp-request (как password-reset), e2e без сети.
5. e2e: otp-login, telegram-bind (mock-транспорт); существующие guest-token/client-auth зелёные.
Гейты P0 v2 + зелёный CI.
```

## Промт R1.3a — Персонал (backend)

```text
Задача R1.3a. Репозиторий: food-backend.
1. Tenant-scoped endpoints (TENANT_OWNER): GET /tenant/staff, POST /tenant/staff/invite
   (код/ссылка TTL 7 д, роль MANAGER/STAFF/COURIER), PATCH /tenant/staff/:id/role,
   POST /tenant/staff/:id/deactivate. MANAGER — read-only.
2. Приглашение принимает существующий auth/register-флоу по коду (invite-таблица),
   пароль задаёт приглашённый; аудит staff.invited/role_changed/deactivated.
3. Нельзя деактивировать себя/последнего OWNER; email/phone уникальность глобальная.
4. Docs + unit/e2e (RBAC, последний owner, инвайт-флоу).
Гейты P0 v2 + зелёный CI.
```

## Промт R1.3b — Страница персонала (food)

```text
Задача R1.3b. Репозиторий: food. Backend R1.3a готов.
1. /admin/settings/staff: список (имя/email/роль-бейдж/статус), invite-модалка
   (роль+ссылка), смена роли, деактивация с confirm; MANAGER read-only.
2. endpoints/staff.ts + mock staffRepository (паритет RBAC/уникальность/последний owner).
3. e2e staff-flow: invite → вход по ссылке → роль; manager не видит кнопок мутации.
Гейты P0 v2 + зелёный CI.
```

## Промт R1.4a — Повтор заказа (food)

```text
Задача R1.4a. Репозиторий: food.
1. Кнопка «Повторить» в /client/orders и /[id]: items снапшота → текущее меню
   (по productId/slug), проверка isStopList/isActive, актуальные цены; недоступные
   позиции пропускаются с тостом; модификаторы переносим только если опции живы.
2. Разница цен — тост «цены изменились»; корзина tenant-изолирована (существующая логика).
3. Unit (маппинг снапшота) + e2e reorder-flow (mock).
Гейты P0 v2 + зелёный CI. Backend не менять.
```

## Промт R1.4b — Избранное и адреса (backend)

```text
Задача R1.4b. Репозиторий: food-backend.
1. Миграция tenant: customer_favorites (customer_id, product_id, unique).
   Endpoints CUSTOMER: GET/POST/DELETE /client/favorites (productId).
2. Адреса: CRUD поверх customers.addresses jsonb (id/label/text/lat/lon, ≤10):
   GET/POST/PATCH/DELETE /client/addresses. Владелец — только своя карточка.
3. Zod DTO, аудит не нужен; unit/e2e (изоляция тенанта/клиента, лимит 10).
4. Docs api-contract + frontend-contract-sync.
Гейты P0 v2 + зелёный CI.
```

## Промт R1.4c — Избранное и адреса UI (food)

```text
Задача R1.4c. Репозиторий: food. Backend R1.4b готов.
1. Сердечко на ProductCard (toggle, оптимистично), раздел «Избранное» в профиле.
2. Адресная книга в профиле: список/добавить/редактировать/удалить (≤10);
   checkout: выбор сохранённого адреса, подстановка текста/координат.
3. endpoints/favorites.ts, endpoints/addresses.ts + mock-паритет; store favorites.
4. e2e: favorite-toggle персистентен после reload; address-picker в checkout.
Гейты P0 v2 + зелёный CI.
```

## Промт R1.5a — Отмена заказа клиентом (backend)

```text
Задача R1.5a. Репозиторий: food-backend.
1. POST /orders/:id/cancel-by-customer (auth CUSTOMER, владелец заказа):
   допустимо только CREATED/CONFIRMED и в окне settings.cancelWindowMin (дефолт 5);
   причина обязательна (≤200). COOKING и далее → 409 ORDER_INVALID_TRANSITION.
2. В одной транзакции: статус CANCELLED, version+1, закрытие активной позиции очереди,
   outbox order.status_changed + queue.updated; оплачен → refund-requested событие (stub).
3. Unit/e2e: окно истекло, чужой заказ, COOKING-запрет, очередь очищена.
4. Docs: машина состояний + settings.
Гейты P0 v2 + зелёный CI.
```

## Промт R1.5b — Отмена в трекинге (food)

```text
Задача R1.5b. Репозиторий: food. Backend R1.5a готов.
1. /client/orders/[id]: кнопка «Отменить заказ» при CREATED/CONFIRMED и окне;
   модалка причины, confirm; после успеха — статус/позиция обновляются realtime.
2. Mock-паритет окна/запретов; admin-борд получает queue.updated (существующий e2e queue).
3. e2e: отмена клиентом → борд/очередь синхронно; COOKING → кнопки нет.
Гейты P0 v2 + зелёный CI.
```

## Промт R1.1c — Live-трекинг (backend)

```text
Задача R1.1c. Репозиторий: food-backend.
1. Courier location: socket-событие courier:location (deliveryId, lat/lon),
   throttle ≤1/5 с, проверка COURIER-владения; last-point в Redis (TTL 120 с).
2. Клиентский неймспейс заказа: событие delivery:location (только токен владельца заказа);
   GET /orders/:id отдаёт lastCourierLocation при активной доставке.
3. Без персистентной истории трека (приватность); docs realtime.md.
4. Unit/e2e (socket-тесты по конвенции test/).
Гейты P0 v2 + зелёный CI.
```

## Промт R1.1d — Карта и метка курьера (food)

```text
Задача R1.1d. Репозиторий: food. Backend R1.1c готов.
1. Зависимость leaflet (BSD-2), тайлы OSM с атрибуцией; компонент DeliveryMap
   вместо DeliveryMapPlaceholder (lazy, SSR-safe).
2. Курьер: watchPosition → socket courier:location (throttle 5 с), кнопка «начать/стоп».
3. Клиент: /client/orders/[id] — карта с меткой курьера (delivery:location),
   fallback «курьер ещё не передал координаты».
4. Mock: фейковые координаты; e2e с geolocation-permission; icons-offline не ломать.
Гейты P0 v2 + зелёный CI.
```
