# Realtime (socket.io)

## Namespaces и изоляция (P0)

| Namespace | Кто подключается | Handshake `auth` | Комнаты |
|---|---|---|---|
| `/client` | гости и клиенты (роль `CUSTOMER` или гость) | `{ token }` (CUSTOMER-JWT) **или** `{ tenantSlug, orderId?, orderToken? }` | `user:{userId}`, `order:{orderId}` — **`tenant:{id}` ЗАПРЕЩЕНА** |
| `/staff` | `TENANT_OWNER/MANAGER/STAFF/COURIER` | `{ token }` (staff-JWT) | `tenant:{tenantId}`, `user:{userId}` |
| `/platform` | `SUPER_ADMIN` | `{ token }` | `platform` |

Правила изоляции:

- **`/client` не входит в `tenant:{id}`** — гость по одному `tenantSlug` не получает события
  чужих заказов. События заказа приходят только в комнаты `order:{orderId}`, а вход в комнату
  требует доказательства владения: `orderToken` (из ответа создания заказа) либо
  CUSTOMER-JWT (L2): email пользователя совпадает с email карточки клиента заказа
  (`sub` платформу ≠ `orders.customerId`, прямая сверка id не работает).
  **A3**: email-proof срабатывает только для **парольных** аккаунтов — claim `emailVerified`
  в access-JWT (`passwordHash != null` при выдаче). Passwordless-гость (created через
  `customer-entry` по чужому телефону) по email НЕ подписывается. Старые токены без claim
  → `emailVerified=false` → email-proof выключен до перелогина (ожидаемое поведение).
- Персональный staff-JWT на `/client` отклоняется (`error:auth` + disconnect) — персонал только `/staff`.
- Тенант обязан быть `ACTIVE` (проверка в БД при handshake).
- Невалидный токен/slug → `error:auth` + отказ соединения.
- События для `/client` — **только проекции** (whitelist-полей; `customerId` и служебные поля
  наружу не отдаются, `src/modules/realtime/client-event-projector.ts`).

## Ready-gate

`order:subscribe`, `sync:resume` и прочие обработчики регистрируются **синхронно** в начале
`handleConnection` — до первого `await`. Клиентское событие может прийти раньше, чем завершится
`authenticate`/`joinRooms` (CONNECT-ack сервер шлёт раньше); обработчик ждёт `ready-gate`
и читает auth-контекст из него. При провале auth сокет отключается, обработчики молча игнорируют.

## Клиентские события (входящие)

| Событие | Payload | Ответ (ack) | Назначение |
|---|---|---|---|
| `hb:ack` | `{ seq }` | — | ответ на `hb:ping` (seq обязателен) |
| `order:subscribe` | `{ orderId, token? }` | `{ ok: true }` / `{ ok: false, code: 'FORBIDDEN' }` | подписка на свой заказ: гостевой `token` ИЛИ CUSTOMER-JWT (L2, proof владения по email — только для парольных аккаунтов, A3) |
| `order:unsubscribe` | `{ orderId }` | — | отписка от заказа |
| `sync:resume` | `{ sequence }` | — | resync после разрыва (см. ниже) |

## Heartbeat (P3 + L1: per-ping дедлайн)

Сервер каждые **15 с** шлёт `hb:ping { seq, t }`, где `seq` — монотонный номер пинга соединения
(1, 2, 3, …). Клиент обязан ответить `hb:ack { seq }` **с тем же seq в течение 5 с**
(per-ping дедлайн `ackTimeoutMs`).

- На каждый пинг ставится **дедлайн 5 с**: ack не пришёл за дедлайн → пропуск (`missedAcks++`).
  Тик интервала пропуски НЕ считает (только шлёт следующий пинг) — счёт только по дедлайнам.
- Засчитывается только ack с seq **последнего** пинга; запоздавший ack старого seq игнорируется.
- Ack в пределах дедлайна сбрасывает таймер и обнуляет `missedAcks`.
- **2 пропуска дедлайна подряд** → `error:heartbeat` + принудительный `disconnect(true)`.
  Формула детекта мёртвого клиента: **t_kick ≈ intervalMs × maxMissedAcks + ackTimeoutMs**
  = 15×2+5 = **~35 с** от подключения (пинги на 15 и 30 с, дедлайны на 20 и 35 с).
  «~20 с» — это момент **первого** пропуска (первый пинг + дедлайн), а не кика.
  Заметка: при `intervalMs = 7500` та же формула даёт ~20 с — это уровень SLA,
  но интервал намеренно оставлен 15 с (редкие пинги, меньше трафика).
- Состояние соединения (`lastPingAt`, `lastAckAt`, `missedAcks`, `lastPingSeq`) хранится в
  `ConnectionRegistry` (наблюдаемость, не бизнес-решения).
- Логика — класс `HeartbeatMonitor` (`src/modules/realtime/heartbeat.ts`), юнит-тесты на fake timers.
  (Не полагаемся на socket.io ping — он не видит зависшие клиенты.)

## resync: `sync:resume`

Клиент отправляет `{ sequence }` — последний видимый sequence (из live-пayload'а или последнего
события `sync:events`). Сервер отдаёт
`sync:events { events: [{ sequence, eventType, aggregateType, aggregateId, payload, createdAt }] }`
(лимит 200, ASC по sequence; курсор — повторный запрос с последним sequence).

Scope соединения:

- `/staff` (TENANT_OWNER/MANAGER/STAFF): события тенанта (`eq(tenantId)`), сырой payload;
- `/staff` **COURIER** (S8): только **свои назначения** — `aggregateType='delivery'`
  (`aggregateId IN` свои доставки) и связанные заказы (`aggregateType='order'`);
  нет курьерского профиля/доставок → `events: []` **без похода в БД** по outbox;
- `/platform`: глобальные события (`tenantId IS NULL`), сырой payload;
- `/client`: **только подписанные заказы** (`aggregateType='order'`, `aggregateId IN (...)`),
  payload — проекции; пустой scope (нет подписок) → `events: []` **без похода в БД**;
- Ошибка выборки → `error:sync`.

## События (исходящие) и маршрутизация

Имя события = `eventType` outbox-строки с точкой, заменённой на двоеточие. Рассылку делает
**outbox-диспетчер** (не сервисы напрямую) — гарантия at-least-once: событие уже в БД в той же
транзакции, что и изменение состояния.

| eventType (outbox) | `/staff` (комната `tenant:{id}`) | `/client` (комната `order:{orderId}`) |
|---|---|---|
| `order.created` | полный payload | проекция `order:created` |
| `order.status_changed` | полный payload | проекция `order:status_changed` |
| `order.cancelled` | полный payload | проекция `order:cancelled { orderId, orderNumber, reason }` |
| `payment.paid` | полный payload | проекция `payment:paid` |
| `queue.order_ready` | полный payload | проекция `order:ready { orderId, orderNumber }` |
| `queue.updated` | полный payload | fan-out по `positions[]` → `order:queue_position { orderId, position, eta }` |
| `menu.updated` | полный payload `{ entity, id, action }` (aggregateType `menu`, orderId null) | **не попадает** (нет orderId → не проектируется на `/client`) |

### R1.1c: геопозиция курьера (не outbox)

`courier:location {deliveryId, lat, lon}` приходит от курьера в `/staff`; гейтвей
проверяет роль COURIER, владение назначением и троттл 5 с, сохраняет последнюю
точку в Redis (`courier:location:{tenantId}:{deliveryId}`, TTL 120 с) и рассылает
в `/client` комнату `order:{orderId}` проекцию `delivery:location`. В outbox
событие не пишется: это ephemeral-данные, история трека не сохраняется
(приватность). Первичная точка доступна в `GET /orders/:id.lastCourierLocation`.

- `menu.updated` пишется в той же транзакции, что и любая admin-мутация меню
  (категория/товар/модификатор/опция): payload `{ entity: 'category'|'product'|'modifier'|'modifier_option', id, action: 'created'|'updated'|'deleted' }`.
  Диспетчер маршрутизирует его только в `/staff`-комнату `tenant:{id}` — витрина гостей
  событие не получает (frontend обновляет меню своим кэш-инвалидом после мутации).

- `queue.order_ready` пишется последним advance'ом очереди (закрытие позиции, заказ → READY)
  в той же транзакции, что и `order.status_changed(to READY)`; также ставит уведомление
  (шаблон `order_ready`). customerId в payload нет — `NotificationsService` резолвит его из
  заказа по `vars.orderId`; гостевой заказ (customer_id NULL) — уведомление пропускается.
- `queue.updated` НЕ зависит от `orderId` строки (aggregateId — тенант): заказы адресуются
  через `positions[]` из payload.
- Проецируются только известные типы; неизвестные eventType на `/client` отбрасываются.
- Глобальные события (`tenantId IS NULL` — `tenant.*`, `subscription.*`) → `/platform`.
- **Все live-пayload'ы содержат `sequence`** (sequence строки outbox, bigint-курсор, монотонен
  глобально) — клиент запоминает максимальный полученный `sequence` и использует его как курсор
  `sync:resume` после реконнекта. Добавка к payload — обратная совместимость не нарушена.

Диспетчер: poll 1 с, батч 100, весь драйн в одной транзакции с
`pg_try_advisory_xact_lock(420001)` (из инстансов драйнит один); **break-on-error** — остаток
пачки ждёт следующего дренажа (гарантия порядка sequence; head-of-line blocking — осознанный
трейд-офф). Уведомления — BullMQ с jobId `evt-{id}` (дедупликация; `:` в jobId BullMQ запрещён).

## ConnectionRegistry

`src/modules/realtime/connection-registry.ts` — in-memory реестр сокетов (id, namespace, userId,
tenantId, connectedAt + heartbeat-состояние P3). **Не** полагаемся на `socket.connected` для
бизнес-решений (например, «курьер онлайн») — только на presence-состояния в БД + registry для метрик.

## Redis adapter

`@socket.io/redis-adapter` ставится **один раз** в `afterInit` корневого сервера
(WeakSet по серверу — устойчив к нескольким app-инстансам; e2e поднимает по одному на файл).
Гейтвеи с namespace получают `Namespace`, а не `Server` — код сам находит корень
(`typeof server.adapter === 'function' ? server : server.server`). Адаптеру нужен отдельный
publisher (`redis.duplicate()`). Масштабирование: несколько инстансов API делят событийный буфер через Redis.

## Клиентский минимум

```js
// Гость (витрина заказа):
const socket = io('http://host:4000/client', {
  auth: { tenantSlug: 'demo-shaurma', orderId, orderToken: customerAccessToken },
});
socket.on('hb:ping', ({ seq }) => socket.emit('hb:ack', { seq })); // обязательно, seq из пинга
socket.on('order:status_changed', render);
// без orderId в handshake — подписка после получения токена:
socket.emit('order:subscribe', { orderId, token: customerAccessToken }, (ack) => { ... });
// авторизованный клиент (L2+A3): JWT-only, token не нужен — владение доказывает
// email из JWT, но только для аккаунта С паролем (claim emailVerified;
// passwordless-гость подписается лишь по orderToken):
const authed = io('http://host:4000/client', { auth: { token: accessToken } });
authed.emit('order:subscribe', { orderId }, (ack) => { ... });
// после реконнекта:
socket.emit('sync:resume', { sequence: lastSeenSequence });

// Персонал:
const staff = io('http://host:4000/staff', { auth: { token: accessToken } });
staff.on('hb:ping', ({ seq }) => staff.emit('hb:ack', { seq }));
staff.on('order:created', render);
```

## Курьерская подсистема — реестр событий (волны K1–K7, план)

Аддитивно к существующим событиям; канон — `docs/courier-system.md` §3–§4 и промт K0 §5.4.
Проектор `/client` — только whitelist-поля (телефон курьера и персданные не проектируются).

**`/staff` → курьеру (персональная комната `user:{userId}`):**

| Событие | Payload | Когда |
|---|---|---|
| `delivery:offer` | `{offerId, deliveryId, pickupAddress, deliveryAddress, distanceMeters, feeKopecks, expiresAt}` | диспетчер создал PENDING-оффер ближайшему кандидату |
| `delivery:offer_closed` | `{offerId, reason: 'DECLINED'\|'EXPIRED'\|'SUPERSEDED'}` | оффер закрыт |
| `delivery:assigned` | существующее (outbox) | курьер принял / менеджер назначил |
| `delivery:cancelled` | `{deliveryId, orderId, reason}` | отмена заказа с активной доставкой |

**`/staff` → персоналу точки (комната `tenant:{id}`, существующий паттерн):**

| Событие | Payload | Когда |
|---|---|---|
| `delivery:escalated` | `{deliveryId, round, reason}` | диспетчер исчерпал раунды/время — нужно ручное назначение |
| `delivery:incident` | `{deliveryId, courierId, type, note}` | курьер заявил инцидент после PICKED_UP |
| `delivery:reported` | `{deliveryId, courierId, note, hasPhoto}` | курьер отчитался о вручении без клиента (немедленно) |
| `delivery:disputed` | `{deliveryId, orderId, reason}` | клиент заявил «не получил» |

**`/client` → комната заказа `order:{orderId}` (whitelist-проектор):**

| Событие | Payload | Когда |
|---|---|---|
| `delivery:status` | `{status, etaMinutes?, courierName?}` | переход статуса доставки (проекция) |
| `delivery:location` | существующее + аддитивно `etaMinutes` | позиция курьера |
| `delivery:confirm_request` | `{windowEndsAt}` | доставка DELIVERED — окно подтверждения 15 мин |
| `delivery:confirmed` | `{deliveryId}` | доставка подтверждена (клиент/авто/арбитраж) |

**Presence (K2):** новое клиентское событие `/staff` `courier:presence {lat, lon}` (без
deliveryId), роль COURIER, троттл 5 с; Redis `courier:loc:{tenantId}:{courierId}` TTL 120 с.
При активной доставке обработчик обновляет и presence, и существующий per-delivery кэш
`courier:location:{tenantId}:{deliveryId}` (одна точка входа). Resume-scope курьера
(`courierResumeScope`) расширяется на его офферы.

**Реализовано в K2 (outbox → realtime):**

| Outbox eventType | Realtime | Куда | Payload | Когда |
|---|---|---|---|---|
| `courier.geo_lost` | `courier:geo_lost` | `/staff` (tenant-комната, полный payload) | `{courierId, courierName, source: 'shift'\|'active_order', ageSeconds, orderId?, orderNumber?}` | watchdog гео-молчания: `source='shift'` — готовность выключена авто (> GEO_FRESHNESS_SECONDS); `source='active_order'` — алерт «связь потеряна» (> GEO_ALERT_SECONDS, NX-дедупликация эпизода) |
| `courier.geo_lost` | `delivery:geo_lost` | `/client` (проекция, whitelist) | `{orderId, orderNumber}` | только `source='active_order'` (есть orderId); персданные курьера не проектируются |
| `courier.speed_anomaly` | `courier:speed_anomaly` | `/staff` (tenant-комната) | `{courierId, speedKmh, distanceMeters, thresholdKmh, prevRecordedAt, recordedAt}` | скорость между точками presence > SPEED_ANOMALY_KMH (интервал 5 с–1 ч); флаг антифрода, денежные санкции — K6 |

Push-клиенту: шаблон `delivery_geo_lost` ( customerId резолвится из `vars.orderId`;
`source='shift'` без заказа — уведомление пропускается, курьер informed через `/staff`).