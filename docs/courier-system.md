# Курьерская подсистема «Ответственная доставка» (канон K0–K7)

Документ — закон для волн K1–K7: машина состояний доставки, диспетчеризация офферов,
доказательства и журнал ответственности, нормы и автоблокировки, безопасность/персданные,
retention. Реестры API/realtime/env/шаблонов — в `docs/api-contract.md` (разделы
«Курьерская подсистема»), «docs/realtime.md» и `docs/courier-env.md` (реестр env).

Продуктовые решения зафиксированы владельцем (§3 промта K0) и не пересматриваются:
эксклюзивный оффер ближайшему, один активный заказ на курьера, переназначение через 10 с,
зона-полигон обязательна для готовности, ETA считаются сами (haversine/скорость транспорта,
никаких платных routing-API), двухконтурное подтверждение доставки (код клиента ИЛИ отчёт
курьера), арбитраж владельца финален.

## 1. Состав подсистемы

| Слой | Сущности/модули | Назначение |
|---|---|---|
| Допуск | `couriers.approval` (PENDING/APPROVED/REJECTED/BLOCKED), `courier_sanctions`, саморегистрация `POST courier/register` | Заявка → решение владельца; блокировки/предупреждения |
| Зона/готовность | `couriers.work_zone` jsonb (полигон), `work_ready`, geo-presence (Redis) | Готовность к смене: APPROVED + зона + георазрешение + свежая позиция |
| Диспетчеризация | `delivery_offers` (PENDING/ACCEPTED/DECLINED/EXPIRED/SUPERSEDED), dispatch-service, BullMQ delayed-jobs | Эксклюзивный оффер ближайшему свободному готовому курьеру |
| Lifecycle | `delivery_orders` (расширенный enum), `DeliveryTransitionService` | Все переходы статусов — только через сервис, всё в журнал |
| Журнал | `delivery_events` (append-only, триггер запрещает UPDATE/DELETE) | 100% переходов: актёр, метод, geo, proof |
| Нормы | счётчики из журнала/офферов, авто-BLOCKED, предупреждения | Дисциплина без денежных штрафов |
| Клиентский контур | ETA, «3 минуты», прибытие, окно подтверждения 15 мин, спор | Прозрачность и двустороннее подтверждение |

## 2. Машина состояний доставки (§5.1)

Enum `delivery_status` расширяется **аддитивно**: + `OFFERED, ARRIVED, CONFIRMED, DISPUTED, FAILED`.
Терминальные: `CONFIRMED, CANCELLED, FAILED`.

| Из | В | Инициатор | Условие/доказательство |
|---|---|---|---|
| WAITING | OFFERED | диспетчер | создан PENDING-оффер ближайшему кандидату |
| OFFERED | ASSIGNED | курьер accept | атомарный claim оффера (`status=PENDING AND expires_at>now() RETURNING`); courierId, assignedAt |
| WAITING/OFFERED | ASSIGNED | менеджер (legacy assign) | PENDING-офферы этого заказа → SUPERSEDED |
| OFFERED | WAITING | expiry/decline | оффер EXPIRED/DECLINED; delayed-job redispatch +REDISPATCH_DELAY_SECONDS |
| ASSIGNED | WAITING | курьер cancel (до PICKED_UP) | причина обязательна; нарушение → счётчик (нормы); +10 с requeue |
| ASSIGNED | PICKED_UP | курьер pickup | код выдачи (hash, constant-time) + geo у точки (мягкий флаг при удалении) |
| PICKED_UP | DELIVERING | курьер «В путь» / авто | авто: курьер дальше 150 м (ARRIVAL_RADIUS) от точки забора |
| DELIVERING | ARRIVED | авто geo / курьер «На месте» | ≤ ARRIVAL_RADIUS от адреса доставки |
| ARRIVED/DELIVERING | DELIVERED | курьер «Подтвердить доставку» | код клиента ИЛИ отчёт (geo + опц. фото + заметка) → немедленный отчёт владельцу (`delivery.reported`) |
| DELIVERED | CONFIRMED | клиент / автоокно / арбитраж | closure_method: `CUSTOMER` / `AUTO_AFTER_REPORT` / `ARBITRATION` |
| DELIVERED | DISPUTED | клиент «Не получил» | причина обязательна; автоокно отменяется |
| DISPUTED | CONFIRMED/FAILED | владелец (арбитраж) | решение + ответственный (COURIER/CUSTOMER/TENANT) + запись навсегда; вина COURIER → BLOCKED |
| любой до DELIVERED | CANCELLED | отмена заказа (orders-flow) | причина; закрытие доставки/платежа по существующему P3-механизму |

Инварианты (тестами и constraint'ами):

1. У доставки в любой момент ≤1 ответственный курьер; в ASSIGNED+ `courierId NOT NULL`.
2. Терминальный статус невозможен без записи закрытия в журнале (актёр, метод, proof).
3. PICKED_UP+ отмена курьером через API запрещена (409) — только incident → арбитраж.
4. Один активный заказ на курьера (partial unique: `status` + `currentOrderId`).
5. Все переходы пишут `delivery_events` **в той же транзакции** (схема `delivery_orders` ⇄ журнал атомарны).
6. Прямые `UPDATE delivery_orders.status` вне transition-сервиса запрещены (арх-тест);
   ручные админ-эндпоинты (assign/status/arbitrate/requeue) тоже идут через сервис и журнал.
   «Тихих» переходов не существует.

`closure_method` (varchar, заполняется при переходе в терминал): `CUSTOMER`,
`AUTO_AFTER_REPORT` (окно 15 мин истекло без ответа клиента), `ARBITRATION`,
`CANCEL` (отмена заказа). Флаг «без подтверждения клиента» = DELIVERED с
`closure_method != 'CUSTOMER'`.

## 3. Диспетчеризация (§5.2)

**Триггеры**: создание доставки в WAITING (точка создания — orders-flow, существующее место
создания `delivery_orders`); requeue после decline/expiry/cancel курьера; ручной requeue
менеджером (`POST tenant/delivery/:id/requeue`).

**Алгоритм (транзакция)**:
1. `SELECT … FOR UPDATE SKIP LOCKED` на `delivery_orders` (доставки в WAITING без активного оффера).
2. Кандидаты: `approval='APPROVED'` ∧ `work_ready=true` ∧ `status='AVAILABLE'` ∧
   `currentOrderId IS NULL` ∧ `deletedAt IS NULL` ∧ нет PENDING-оффера ∧ geo-presence свежий
   (Redis, возраст ≤ GEO_FRESHNESS_SECONDS) ∧ `isInsideDeliveryZone(точка доставки, work_zone)`.
3. Ранжирование: `haversine(presence → адрес доставки)` asc; tie-break: рейтинг desc,
   затем раньше заступил (`couriers.createdAt` asc).
4. Ближайшему — **один** PENDING-оффер (эксклюзивный), TTL = OFFER_TTL_SECONDS.
   Round +1; отказавшийся/пропустивший курьер исключается из этого заказа.

**Accept**: атомарный claim
`UPDATE delivery_offers SET status='ACCEPTED' WHERE id=… AND status='PENDING' AND expires_at>now() RETURNING`
— нет строки = 409 `OFFER_CLOSED` («заказ ушёл другому»). Далее в той же транзакции:
доставка ASSIGNED (courierId, assignedAt), курьер DELIVERING + currentOrderId, генерация
pickup-кода, журнал, outbox-уведомления, realtime `delivery:assigned`.

**Decline/expiry**: оффер DECLINED/EXPIRED, доставка обратно в WAITING, BullMQ delayed-job
`redispatch:{deliveryId}` (+REDISPATCH_DELAY_SECONDS). Decline — с обязательной причиной из
справочника; счётчик отказов (нормы).

**Раунды/эскалация**: после DISPATCH_MAX_ROUNDS или DISPATCH_ESCALATE_AFTER_SECONDS —
эскалация менеджеру (realtime `delivery:escalated` + пуш `delivery.escalated`), доставка
остаётся WAITING, ручное назначение доступно.

**Идемпотентность job'ов**: детерминированные jobId
(`offer-expiry:{offerId}`, `redispatch:{deliveryId}:{round}`, `confirm-window:{deliveryId}`),
проверка актуального статуса при исполнении (устаревший job — no-op).

## 4. Доказательства и журнал (§5.3, K4)

`delivery_events` — append-only: `id, tenant_id, delivery_id FK, type, actor_user_id,
courier_id, geo jsonb, payload jsonb, created_at`. Триггер (DO $$, идемпотентно) запрещает
UPDATE/DELETE. Индексы `(delivery_id, created_at)`, `(courier_id, created_at)`.
Каждый переход доставки пишет событие в той же транзакции.

**Коды** (crypto.randomInt, 4 цифры; в БД только sha256, сравнение constant-time
существующей утилитой; plaintext не логировать/не класть в события):
- **pickup-код** — генерация при ASSIGNED; plaintext только `GET tenant/delivery/:id/pickup-code`
  (персонал точки, только активная доставка, роли OWNER/MANAGER/STAFF); курьер вводит при
  PICKED_UP вместе с geo у точки (мягкий флаг при удалении — GPS-дрейф не блокирует).
- **confirmation-код** — генерация при создании доставки; plaintext только клиентскому
  proof-эндпоинту `GET client/orders/:id/delivery` (proof: orderToken или CUSTOMER-JWT);
  клиент может подтвердить кнопкой без кода.
- Подбор кодов: Redis-счётчик попыток ≤ CODE_MAX_ATTEMPTS (5), затем лок + событие.

**Confirm (DELIVERING/ARRIVED → DELIVERED)** — две ветки:
1. Код клиента (опционален — кнопка): constant-time сверка hash.
2. Отчёт курьера («клиент не подтверждает»): geo (lat/lon/accuracyM) + опц. фото
   (tenant-files модуль) + заметка → DELIVERED + **немедленный** `delivery.reported`
   владельцу (push + realtime в комнату тенанта) + флаг в закрытии.

**Окно клиента**: DELIVERED → `delivery.confirm_request` (окно
CUSTOMER_CONFIRM_WINDOW_MINUTES=15 мин) + delayed-job `confirm-window:{deliveryId}`.
Клиент: подтвердил (`CUSTOMER`) / «Не получил» (DISPUTED, окно отменяется) / молчание
(AUTO_AFTER_REPORT). Клиентский confirm/dispute выигрывают гонку с job'ом (атомарный claim
`WHERE status='DELIVERED'`).

**Спор и арбитраж**: DISPUTED → владелец `POST tenant/delivery/:id/arbitrate`
(decision DELIVERED|NOT_DELIVERED, responsible COURIER|CUSTOMER|TENANT, note). Решение
финально, журналируется навсегда. NOT_DELIVERED с виной COURIER → FAILED + approval=BLOCKED
+ sanction-запись + refund-путь (существующий refund-механизм P3).

**ETA** (§3.6): `haversine(курьер→адрес) / скорость по транспорту` (пешком 5, вело 15,
авто 25 км/ч; env COURIER_SPEED_*_KMH). Пересчёт при каждой позиции курьера; аддитивно в
`delivery:location` и `GET client/orders/:id/delivery`. Пуш «заказ доставляется» — при
ETA ≤ ETA_NEAR_MINUTES (3), атомарный claim `eta_near_sent_at IS NULL … RETURNING`
(ровно один раз на заказ); прибытие ≤ ARRIVAL_RADIUS (150 м) — пуш «курьер у адреса».

## 5. Нормы и автоблокировки (§5.6; счётчики только из журнала/офферов)

Денежные штрафы курьерам ВНЕ scope — только рейтинг/блокировки/предупреждения.

| Норма | Порог (env) | Реакция |
|---|---|---|
| Пропуск оффера (EXPIRED) | счётчик | учёт в статистике |
| DECLINE подряд | DECLINE_WARN_THRESHOLD=5 | предупреждение владельцу (`courier.sanction_warning`) |
| Cancel после accept | CANCEL_AFTER_ACCEPT_BLOCK_THRESHOLD=3 за 7 дней | approval=BLOCKED (авто) + sanction + пуш курьеру + алерт владельцу; разблок только владельцем (журнал) |
| Гео-молчание в смене | > GEO_FRESHNESS_SECONDS | work_ready=false (авто) + журнал + пуш `delivery.geo_lost` |
| Гео-молчание с заказом | > GEO_ALERT_SECONDS | алерт владельцу + клиенту «связь с курьером потеряна» (проекция) |
| Подтверждение дальше CONFIRM_RADIUS | 300 м | мягкий флаг (не блок — GPS-дрейф) |
| Аномальная скорость между точками | > SPEED_ANOMALY_KMH=150 | флаг антифрода (журнал + админ-фильтр «флаги») |
| Арбитраж NOT_DELIVERED, вина COURIER | — | BLOCKED + sanction |

Watchdog (`courier-watchdog`, repeatable BullMQ job, каждые 15 с): обход ready-курьеров,
протухание presence → work_ready=false + журнал + geo_lost; активный заказ и гео-молчание
> GEO_ALERT → алерт.

## 6. Безопасность и персданные

- Guard-chain не ослабляется: throttler → JWT → roles → tenant-membership → plan-features.
  Мутирующие эндпоинты — @Throttle по образцу существующих.
- Tenant-изоляция всех новых запросов (`withTenantTx`, `SET LOCAL search_path`); арх-тесты границ.
- Клиентские эндпоинты — только proof-владения заказом (orderToken или CUSTOMER-JWT c
  emailVerified); `/client` без tenant-комнаты (существующее правило).
- **Геожурнал**: доступен OWNER/MANAGER тенанта и самому курьеру (только свои записи);
  клиенту — только проекции его заказа (позиция курьера без телефона/персданных).
- Коды и токены — не в логах/realtime-событиях/outbox-payload'ах (только hash/факты).
- Оферта: `POST courier/register` без `agreementVersion='v1'` → 422; версия и `agreed_at`
  фиксируются (доказательство акцепта).
- Realtime: персональная комната курьера `user:{userId}` на `/staff`; resume-scope
  расширить на его офферы (`courierResumeScope`); whitelist-проектор `/client` обязателен.

## 7. Retention

- `delivery_events` — журнал ответственности: хранится **постоянно** (записи арбитража и
  закрытий не удаляются); geo-точки в payload — срок хранения ограничивается политикой
  тенанта (см. retention-политику в K7; расширение cleanup-job — идемпотентной миграцией).
- Geo-presence — Redis TTL 120 с (не персистентно).
- Фото-доказательства — существующий storage/quota tenant-files; удаление по той же политике.
- Sanction-записи — permanent (журнал блокировок/разблокировок).

## 8. Существующий фундамент (проверен, переиспользуем — K0 аудит)

- `tenant/couriers.ts`: status `AVAILABLE/DELIVERING/OFFLINE`, `currentOrderId`, `userId` →
  public.users (роль COURIER в enum `user_role`), phone, `ratingOverrideHundredths`, deletedAt.
  Зон/готовностей/допуска НЕТ — добавляет K1.
- `tenant/delivery-orders.ts`: enum из 6 статусов, courierId, orderId unique, адреса jsonb,
  distanceMeters, estimatedMinutes, feeKopecks, assignedAt/pickedUpAt/deliveredAt.
- Эндпоинты: tenant `POST tenant/delivery/:id/assign`, `PATCH tenant/delivery/:id/status`,
  `GET tenant/delivery`, `POST calculate-fee`; courier `GET courier/delivery`,
  `GET courier/delivery/:id`, `GET courier/earnings`, `POST courier/delivery/:id/accept`,
  `POST courier/delivery/:id/location`. Decline/офферов/автодиспетчера НЕТ — добавляет K3.
- Гео: `common/geo/haversine.ts`, `common/geo/zone.ts` → `DeliveryZoneJson` +
  `isInsideDeliveryZone(point, zone)` — point-in-polygon ГОТОВ.
- Позиция курьера: socket `/staff` `courier:location {deliveryId,lat,lon}`, троттлинг 5 с,
  проверка владельца назначения, Redis-кэш **per-delivery** TTL 120 с; клиенту — проекция
  `delivery:location` в комнату заказа. Для диспетчеризации нужен отдельный per-courier
  presence (K2): `courier:presence {lat,lon}` → Redis `courier:loc:{tenantId}:{courierId}` TTL 120 с.
- Realtime: `/client` — proof-владения + whitelist-проектор; `/staff` — resume-scope курьера.
- BullMQ очереди + repeatable-паттерн; outbox с dead-letter (T08: attempts/last_error/status
  'pending'|'dead', OUTBOX_MAX_ATTEMPTS) — новые события подсистемы не остановят уведомления.
- Уведомления: notification_templates (seed, snake_case slug'и: `order_created`,
  `order_delivering` и т.п.) + push_subscriptions + Telegram-канал. Outbox-события
  доставки: `delivery.assigned`, `delivery.status_changed` (`delivery.created` НЕТ —
  создание доставки покрыто `order.created`). ⚠ Разрыв: `NOTIFICATION_MAP` маппит
  `order.status_changed` → slug `order_status_changed`, которого в seed нет — зафиксировано
  в отчёте K0, чинится в волне шаблонов (§5.7).
- Файлы: tenant-files модуль (загрузка/валидация) — фото-доказательства (K4).
- Auth: регистрация email+пароль, refresh-семьи, scrypt, constant-time сравнения,
  sha256-хранилище токенов — утилиты переиспользуются.
- Отмены (P3, T04/T05): стафф-отмена PAID → refund.requested; клиентская отмена закрывает
  WAITING-доставку и PENDING-платёж → FAILED. Новые отмены не оставляют висячих денег.

## 9. Будущее (не в scope, бесплатно/опционально)

- Self-hosted тайлы OSM (своё зеркало) — снятие зависимости от публичного тайл-сервера.
- OSRM self-hosted — точный routing вместо haversine/скорость (сейчас ETA считаем сами).
- SMS-верификация телефона при допуске — платный канал, запрещён; сейчас верификация
  владельцем вручную, Telegram — опция.