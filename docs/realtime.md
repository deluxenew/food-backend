# Realtime (socket.io)

## Namespaces

| Namespace | Кто подключается | Комнаты |
|---|---|---|
| `/client` | гости/клиенты | `tenant:{tenantId}`, при входе гостя — личная комната |
| `/staff` | TENANT_OWNER/MANAGER/STAFF/COURIER | `tenant:{tenantId}` |
| `/platform` | SUPER_ADMIN | `platform` |

Аутентификация — тот же JWT (`Authorization: Bearer` при handshake). Невалидный токен →
`error:auth`, отказ соединения. `platform` принимает только SUPER_ADMIN.

## Heartbeat (application-level)

Сервер каждые **15 с** шлёт `hb:ping {t}`; клиент обязан ответить `hb:ack`.
**2 пропуска подряд** → `error:heartbeat` + принудительный `disconnect(true)`.
(Не полагаемся на socket.io ping — он не видит зависшие клиенты.)

## resync: `sync:resume`

Клиент отправляет `{ sequence }` — последний видимый sequence. Сервер выбирает из
`public.outbox_events` все события тенанта **после** этого sequence (лимит 200) и отдаёт
`sync:events { events: [{sequence, eventType, aggregateType, aggregateId, payload, createdAt}] }`.
Ошибка → `error:sync`. Это покрывает разрывы связи без потери событий.

## События (исходящие)

Имя события = `eventType` outbox-строки с точкой, заменённой на двоеточие:

| eventType (outbox) | socket event | куда |
|---|---|---|
| `order.created` | `order:created` | `/staff` + `/client` |
| `order.status_changed` | `order:status_changed` | `/staff` + `/client` |
| `payment.paid` | `payment:paid` | `/staff` + `/client` |

Рассылку делает **outbox-диспетчер** (не сервисы напрямую) — гарантия at-least-once:
событие уже в БД в той же транзакции, что и изменение состояния.

## ConnectionRegistry

`src/modules/realtime/connection-registry.ts` — in-memory реестр сокетов (id, userId, tenantId,
namespace). **Не** полагаемся на `socket.connected` для бизнес-решений (например, «курьер онлайн») —
только на presence-состояния в БД + registry для доставки.

## Redis adapter

`@socket.io/redis-adapter` ставится **один раз** в `afterInit` корневого сервера
(`createAdapter(publisher, subscriber)`). Гейтвеи с namespace получают `Namespace`, а не `Server` —
код сам находит корень (`typeof server.adapter === 'function' ? server : server.server`),
чтобы не падать при нескольких namespace. Масштабирование: несколько инстансов API делят
событийный буфер через Redis.

## Клиентский минимум

```js
const socket = io('http://host:4000/client', { auth: { token } });
socket.on('hb:ping', () => socket.emit('hb:ack'));           // обязательно
socket.emit('sync:resume', { sequence: lastSeenSequence });  // после реконнекта
socket.on('order:status_changed', render);
```