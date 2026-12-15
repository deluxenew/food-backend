# Приёмочный отчёт — «Управление меню владельцем» (ревью B1–B5 / F1–F8 / T1–T3, браузерная верификация S1–S12)

Дата прогона: 2026-12-15, 17:13:20–17:14:38 (локальное время, run 6).
Итог: **S1–S12 — 12/12 PASS** против live backend (real mode), единый браузерный контекст Playwright.

## 1. Окружение прогона

| Компонент | Значение |
|---|---|
| Frontend | `:3000`, dev, real mode (`.env`: mocks=false, API base `http://localhost:4000/api/v1`, дефолтный тенант `demo-shaurma`) |
| Backend | `:4000`, `node dist/src/main.js`, `API_PUBLIC_URL=http://localhost:4000`, `DATABASE_URL=postgres://app:app@127.0.0.1:5432/shawarma` (IPv4 — см. отклонение №8), `RATE_LIMIT_ENABLED=false` (не влияет — см. отклонение №7) |
| БД/Redis | docker: `backend-postgres-1` (5432), `backend-redis-1` (6379), schema `tenant_demo_shaurma` |
| Логин | `/admin/login`, `owner@demo.local` / `ChangeMe123!` (staff: `staff@demo.local`) |
| Раннер | `artifacts/browser-verify.mjs` ( chromium из `@playwright/test`), один persistent context на весь прогон, cookies не чистятся, навигация по факту (селектор/URL), элементы по `data-testid`, скриншот+network+console на каждый шаг |

## 2. Коммиты и гейты

**Backend** (`D:\pro\food\backend`): `31dcb24` — B1–B5 + T1 (pushed).
**Frontend** (`D:\pro\food\frontend`): `69faa48` — F1–F8 + T2/T3; `985765f` — инвариант старой цены + фото-форма + витрина фото/старой цены; `b04bfd6` — синхронизация `docs/api-contracts.md` (pushed).

Гейты (зелёные на момент коммитов, код с тех пор не менялся):
- Backend: `lint`, `typecheck`, `build`, `test`, `test:arch`, `test:e2e` (включая admin-menu e2e).
- Frontend: `lint`, `typecheck`, `test` (unit 290/290), `test:e2e` (mock 48/48).

## 3. Находки ревью → статус

### Backend

| ID | Находка | Статус | Файлы | Доказательства |
|---|---|---|---|---|
| B1 | Агрегат-контракт мутаций модификаторов/опций: `GET /admin/menu/products/:id` отдаёт строку + `modifiers[]` с `options[]`; мутации групп/опций возвращают агрегат; цепочка владения при PATCH/DELETE | DONE | `src/modules/menu/menu.service.ts`, `src/modules/menu/menu.controller.ts`, `test/e2e/admin-menu.e2e-spec.ts` | S6: `adminGetProduct` скрытого товара → 200, агрегат с `options[]` (Чесночный 0 default, Острый 30 default); `network/06-network.json`; S7: PATCH группы 422 с телом валидации |
| B2 | Инвариант `maxSelect`: дефолтных опций не может быть больше `maxSelect` → 422 `VALIDATION_ERROR` с `details.defaults` | DONE | `src/modules/menu/menu.service.ts` | S7: прямой PATCH `{maxSelect:1}` при 2 дефолтах → 422, `details:{modifierId, maxSelect:1, defaults:2}` (`results.json` S7) |
| B3 | `deleteCategory` скоупится по `tenantId` (защита от межтенантного удаления) | DONE | `src/modules/menu/menu.service.ts` | backend e2e/unit; S11 (межтенантная мутация → 403 FORBIDDEN) |
| B4 | Uploads проверяют magic-bytes (jpeg/png/webp), а не только расширение; 413/415 | DONE | `src/modules/menu/menu-upload.service.ts` | S3: загрузка PNG → 201 `{url}`; S4: фото реально грузится (`naturalWidth=64`), CORS-чисто; 413/415 — backend e2e |
| B5 | Документы: `api-contract.md`, `frontend-contract-sync.md`, `realtime.md` актуализированы | DONE | `docs/api-contract.md`, `docs/frontend-contract-sync.md`, `docs/realtime.md` | grep-сверка контрактов (409 slug, 422 maxSelect/defaults, агрегаты, 415, `oldPriceKopecks`/`preparationTimeMin`) — раздел 6 |
| T1 | e2e-покрытие admin-menu (+ afterAll-зачистка e2e-сущностей) | DONE | `test/e2e/admin-menu.e2e-spec.ts` | backend `test:e2e` зелёный |

### Frontend

| ID | Находка | Статус | Файлы | Доказательства |
|---|---|---|---|---|
| F1 | Характеристики товара (время/вес/ккал) в админ-таблице, форме, мапперах и типах | DONE | `app/pages/admin/menu/products.vue`, `app/components/domain/menu/ProductForm.vue`, `app/services/api/mappers.ts`, `app/types/domains/menu.ts`, `app/stores/domain/menu.ts` | S3: строка «15 мин · 350 г · 450 ккал», network-assert `preparationTimeMin:15, weightGrams:350, calories:450`; S5: «20 мин» после правки |
| F2 | Лимиты форм — паритет с backend zod (имя ≤100/200, описание ≤1000, slug 2–100, maxSelect ≤20, цена — число) | DONE | `CategoryForm.vue`, `ModifierGroupEditor.vue`, `app/pages/admin/menu/modifiers.vue`, `ProductForm.vue` | S8: slug-валидация «Slug должен быть 2–100…»; S7: клиентский блок maxSelect; unit-тесты |
| F3 | Читаемые 403/409: английский дефолт Nest-гардов заменяется русской причиной; дубли slug показываются пользователю | DONE | `app/services/api/interceptors.ts`, страницы меню | S2: дубль категории → 409, русское сообщение UI; S10: staff → 403 |
| F4 | Русские мок-данные меню | DONE | `app/services/mock/data/{products,categories,orders,queue,analytics}.ts` | frontend unit + mock e2e (48/48) |
| F5 | Гидрация карточки товара: payload-кэш не игнорируется в mock; серверный 404 не ломает свежесозданный товар | DONE | `app/pages/client/menu/[slug].vue` | mock e2e (48/48), unit |
| F6 | Клиентская копия инварианта B2: подсказка «Дефолтных опций: N…» + блокировка сабмита при `defaultsCount > maxSelect` | DONE | `ModifierGroupEditor.vue` | S7: ошибка «Дефолтных опций 2 — не может быть больше выбранного максимума (1)», серверное состояние не изменилось (legend «до 2») |
| F7 | Инвариант старой цены зеркалит backend: `oldPrice` строго больше `price` | DONE | `ProductForm.vue` (985765f) | S5 (отклонение №1: oldPrice 400 при цене 300); unit `menu-admin-crud.spec.ts` |
| F8 | Загрузка фото товара в форме + витрина показывает фото и зачёркнутую старую цену | DONE | `ProductForm.vue`, `ProductCard.vue`, `ProductDetail.vue` (985765f) | S3: upload → 201; S4: `img.naturalWidth=64`, `textDecorationLine` содержит `line-through` |
| T2 | Unit-покрытие (admin CRUD, мапперы, stop-list, reset стора) | DONE | `tests/unit/services/menu-admin-crud.spec.ts`, `mappers.spec.ts`, `menu-stoplist.spec.ts`, `stores/menu-reset.spec.ts` | frontend `test` 290/290 |
| T3 | e2e-покрытие admin-CRUD меню | DONE | `tests/e2e/admin-menu-crud.spec.ts` | frontend `test:e2e` (mock) 48/48 |

## 4. Браузерные сценарии S1–S12 (run 6)

| ID | Сценарий | Статус | Ключевые доказательства |
|---|---|---|---|
| S1 | Логин owner → дашборд, чистая консоль | PASS | redirect на `/admin`, `consoleErrors: 0` |
| S2 | Создание категории + дубль → 409 | PASS | POST 201 → дубль 409 `CONFLICT`, русское сообщение UI (`network/02-network.json`) |
| S3 | Товар: 250 ₽ / oldPrice 300 / 350 г / 450 ккал / 15 мин / теги / фото | PASS | POST 201, тело: `priceKopecks:25000, oldPriceKopecks:30000, preparationTimeMin:15, weightGrams:350, calories:450`; upload 201; строка таблицы с характеристиками (`network/03-network.json`) |
| S4 | Витрина: фото + зачёркнутая старая цена, без CORS-ошибок | PASS | `imgSrc=…/uploads/<tenantId>/<uuid>.png`, `naturalWidth=64`, `line-through`; 0 CORS/console ошибок (`network/04-network.json`) |
| S5 | Цена → 300, время → 20; витрина показывает «300,00» | PASS | PATCH 200; витрина «300,00» (poll с reload до окна SSR-кэша) |
| S6 | Stop-list: товар исчез из публичного API и витрины; модификаторы скрытого товара через агрегат | PASS | прямой `GET /menu`: slug отсутствует (сразу, кэш backend инвалидирован `setAvailability`); витрина: карточка исчезла; `GET /admin/menu/products/:id` скрытого товара → 200 с агрегатом `options[]`; опция «Острый» 30 → правка цены «40,00» |
| S7 | maxSelect-инвариант: UI-блок (F6) + серверный 422 (B2) | PASS | клиентская ошибка «Дефолтных опций 2 — не может быть больше выбранного максимума (1)»; прямой PATCH → 422 `VALIDATION_ERROR`, `details.defaults=2` |
| S8 | Slug-край: «Ы» → пустой авто-slug + подсказка; «y-test» → успех | PASS | hint показан, валидация slug при пустом; создание со slug `y-test` → строка в таблице |
| S9 | Удаление товаров; заказ в истории показывает снапшот | PASS | товары удалены (строки исчезли, витрина чиста после окна кэша); `/admin/orders/<id>` — снапшот состава нетронут (`snapshotIntact:true`) |
| S10 | RBAC: staff → 403 (включая GET), гость → редирект | PASS | `mutationStatus:403`, гость редиректут на login |
| S11 | Изоляция тенантов | PASS | контекст чужого тенанта: чужих товаров demo нет; межтенантная мутация (token owner@demo + `X-Tenant-Slug: costroma-grill`) → 403 `FORBIDDEN`; возврат в demo — своё меню работает |
| S12 | Сетевой аудит сессии | PASS | 489 запросов;statuses: только ожидаемые 403×3 (staff S10: GET categories, GET products, POST categories) и 409×1 (дубль S2); **429 — 0, 5xx — 0, pageerror — 0** (`audit.json`) |

## 5. Отклонения и наблюдения

1. **S5 oldPrice = 400 (не 300).** Инвариант backend — `oldPriceKopecks` СТРОГО больше `priceKopecks` (422 «Старая цена должна быть больше текущей»); пара 300/300 не проходит валидацию. Прогон ставит 400 при цене 300. Фронтенд (F7) зеркалит инвариант.
2. **S7 серверный 422 доказан прямым PATCH** с owner-токеном из cookie `sp_session` (+`X-Tenant-Slug`): клиентская валидация (F6) блокирует запрос в UI до отправки — это by design, поэтому 422 проверяется на уровне API в том же сценарии.
3. **S10: staff STAFF получает 403 и на GET, и на мутации** (аудит S12 зафиксировал оба GET-403).
4. **S11: тенанты сидируются одинаковыми каталогами** — изоляция доказывается отказом (межтенантная мутация → 403) и отсутствием данных demo в чужом контексте, а не уникальными именами.
5. **БД: `UNIQUE (tenant_id, slug)` без учёта `deleted_at`** — soft-deleted строки занимают slug, повторное создание получает 409. Раннер делает hard-purge тестовых остатков в начале прогона (`sqlPurge()`, `artifacts/purge.sql`) — необходимость тест-харнесса, не дефект продукта (поведение soft-delete корректно).
6. **SSR-кэш публичного меню на фронте (TTL 30s, память серверного процесса) НЕ инвалидируется админ-мутациями** (`invalidateMenuCache` — только клиентская память браузера). Витрина подхватывает изменения после истечения TTL; раннер поллит с reload до 40s. Backend-кэш меню (TTL 60s) инвалидируется `setAvailability` — доказано мгновенным API-чеком в S6. *Наблюдение-кандидат на будущее (вне scope приёмки): инвалидировать серверный SSR-кэш по `menu.updated`.*
7. **Throttler 100 req/60s (Redis)**: раннер сбрасывает счётчики `throttle:*` перед каждым сценарием и каждой админ-загрузкой (админ-страница делает ~15 GET из-за N+1 в `useMenuAdmin.loadAdmin`). Аудит S12: 429 — 0. *Наблюдение: `RATE_LIMIT_ENABLED` объявлен в `env.schema.ts` (default true), но НЕ подключён в `ThrottlerModule.forRoot` (app.module.ts:36–40) — мёртвый конфиг; кандидат на отдельный фикс.*
8. **Backend запущен с `DATABASE_URL` на IPv4 (`127.0.0.1`)**: `localhost` в этом окружении резолвится в `::1`, Docker-proxy на IPv6:5432 не отвечает (`ETIMEDOUT`),health-check postgres — fail. Это особенность окружения, не дефект приложения (`.env` с `localhost` работает там, где IPv6-листенер есть).
9. **`products.version` фронтом не используется** (оптимистичная конкурентность не подключена) — наблюдение.
10. **Правка copy-semantics в mock — только mock-parity** (не влияет на real mode).

## 6. Синхронизация контрактов

`api-contract.md` (backend) ↔ `api-contracts.md` (frontend) ↔ `frontend-contract-sync.md` (backend) сверены:
- 409 `CONFLICT` с `details.slug` на дублях slug категорий/товаров — есть в обоих;
- 422 `VALIDATION_ERROR` c `details.defaults` (maxSelect) и `details.oldPrice` (старая цена) — есть в обоих;
- агрегаты мутаций модификаторов/опций (`{...modifier, options[]}`, `{...option}`) — есть в обоих;
- `GET /admin/menu/products/:id` → строка + `modifiers[]`/`options[]` — есть в обоих;
- uploads: multipart `file`, jpeg/png/webp (magic-bytes), ≤5MB, 413/415, абсолютный URL из `API_PUBLIC_URL` — есть в обоих;
- новые поля товара `preparationTimeMin`/`weightGrams`/`calories`/`oldPriceKopecks` — есть в обоих;
- кэш-политика: backend menu TTL 60s (инвалидация мутациями) / frontend SSR TTL 30s (по TTL) — зафиксировано в отклонении №6.

Синхрон-коммит: `b04bfd6` (frontend `docs/api-contracts.md`), backend-сторона — `31dcb24`/`5abfd08` (`docs/api-contract.md`, `docs/frontend-contract-sync.md`).

## 7. Инструкции повторного прогона

1. Сервисы: docker `backend-postgres-1`, `backend-redis-1`; backend `:4000`:
   ```powershell
   # D:\pro\food\backend
   $env:Path = "C:\Users\deluxenew\AppData\Local\nvm\v24.14.0;" + $env:Path
   $env:API_PUBLIC_URL = "http://localhost:4000"
   $env:DATABASE_URL = "postgres://app:app@127.0.0.1:5432/shawarma"  # IPv4 — см. отклонение 8
   Start-Process node -ArgumentList "dist/src/main.js" -WorkingDirectory "D:\pro\food\backend" -WindowStyle Hidden
   # проверка: GET http://localhost:4000/health/ready → 200 {"status":"ok"}
   ```
2. Frontend `:3000` (real mode): `.env` — mocks=false, API base `http://localhost:4000/api/v1`, дефолтный тенант `demo-shaurma`; `npm run dev`.
3. Гейты (перед прогоном): backend — `npm run lint && npm run typecheck && npm run build && npm test && npm run test:arch && npm run test:e2e`; frontend — `npm run lint && npm run typecheck && npm test && npm run test:e2e`.
4. Прогон (идемпотентен — `sqlPurge()` чистит остатки в начале):
   ```powershell
   # D:\pro\food\frontend
   $env:Path = "C:\Users\deluxenew\AppData\Local\nvm\v24.14.0;" + $env:Path
   node artifacts/browser-verify.mjs 2>&1 | Tee-Object -FilePath artifacts/browser-run-7.log
   ```
   Ожидаемо: `Итого: 12/12 pass`, exit code 0.

## 8. Артефакты

- `artifacts/browser/results.json` — 12/12 pass, detail по каждому сценарию;
- `artifacts/browser/audit.json` — 489 запросов, 403×3 + 409×1 (ожидаемые), 429/5xx/pageerror — 0;
- `artifacts/browser/session-network.json` — полный сетевой лог сессии;
- `artifacts/browser/shots/` — 26 скриншотов (успех + FAIL-крошечки нет);
- `artifacts/browser/network/01..12-network.json`, `console/01..12-console.json` — per-сценарий;
- `artifacts/browser-run-{1..6}.log` — логи прогонов (run 6 — финальный);
- `artifacts/purge.sql`, `artifacts/upload-fixture.png` — вспомогательные файлы харнесса.

Итог: **B1–B5, F1–F8, T1–T3 — DONE; S1–S12 — 12/12 PASS с браузерными доказательствами; контракты синхронизированы.**