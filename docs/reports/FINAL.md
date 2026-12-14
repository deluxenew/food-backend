# Финальный отчёт — backend defect-fix программа

База: `1bc598e5` (main). Ветка: `main`, HEAD программы — `c0315c1`.
Ничего не push'ено (по запросу задачи — только локальные коммиты).

## Состав программы (коммиты по порядку)

| Пакет | Коммит | Суть | Отчёт |
|---|---|---|---|
| M1 | `384f1ce` | арх-правило 5: тенант-схема ≠ соединение; фикс `ad_stats_daily` | [M1.md](M1.md) |
| M2 | `e564fc2` | advance очереди только из COOKING (409 без мутаций) | [M2.md](M2.md) |
| M3 | `1fb4b28` | `release(true)` только при битом соединении | [M3.md](M3.md) |
| M4 | `e6b961b` | рабочие часы — массив окон; миграция `002`; демо 24/7 | [M4.md](M4.md) |
| M5 (+M5.6) | `7d665ed`, `09eb6bc` | `queue.order_ready` outbox + уведомление; e2e T1 оба события | [M5.md](M5.md) |
| L1 | `08d5d08` | heartbeat per-ping дедлайн 5с (детект ~20с) | [L1.md](L1.md) |
| L2 | `29fdb7f` | `order:subscribe` по CUSTOMER-JWT (proof по email) | [L2.md](L2.md) |
| L3 | `f40f807` | `getOrder`: `queuePosition`/`estimatedMinutes` | [L3.md](L3.md) |
| L4 | в составе `7d665ed` | docs/realtime.md строка `order.cancelled` | [L4.md](L4.md) |
| L5 | `c0315c1` | правила модификаторов `is_required`/`max_select` | [L5.md](L5.md) |

## Финальные прогоны (после всех пакетов)

Инфраструктура: `docker compose up -d postgres redis mailhog` (PG16, Redis; миграции
и сид — идемпотентный globalSetup e2e).

| Гейт | Результат |
|---|---|
| `npm run lint` | 0 ошибок (2 ПРЕЖДУЩИХ warning `no-console` в `scripts/backfill-stats.ts` — вне области задач) |
| `npm run typecheck` | зелёный (TS strict) |
| `npm run build` | зелёный (`nest build`) |
| `npm test` (unit) | **105/105**, 14 файлов (~1.2 с) |
| `npm run test:e2e` | **33/33**, 8 файлов (~26 с) |

E2e-набор (8 файлов): working-hours (2), tenant-isolation (9), refresh-race (2),
realtime-isolation (7, incl. T7 L2), queue-ready (4, incl. T4 L3),
platform-tenant-stats (2), password-reset (3), idempotency-replay (4).

Новые тесты программы: with-tenant-tx.spec.ts (6, M3), notifications.service.spec.ts
(6, M5), working-hours.e2e-spec.ts (2, M4), queue-ready T3-переписан (M2),
heartbeat.spec.ts переписан (10, L1), realtime-isolation T7 (L2), queue-ready T4 (L3),
modifier-rules.spec.ts (7, L5).

## Соблюдение правил задачи

- Zero new deps — подтверждено (package.json не менялся; boundaries.spec правило 3).
- Тенантовые таблицы — только через `withTenantTx` (правило 5 закреплено тестом в M1).
- Outbox — только через `writeOutboxEvent` в той же транзакции.
- REST-переименований нет; меню/ads/analytics/delivery не тронуты сверх интеграционных точек.
- Изменения существующих тестов обоснованы: T3 queue-ready (M2 — закреплял дефект),
  heartbeat.spec (L1 — закреплял старую модель). Остальные — новые файлы.

## Осознанные отклонения (сводно)

1. **M1**: фикс бага `ad_stats_daily` (прямой db-write → `withTenantTx`); 5 файлов-хелперов
   для выполнения правила 5.
2. **M2**: T3 переписан под новую семантику 409-без-мутаций.
3. **M3**: `release(true)` только при throw ROLLBACK (`broken`); штатный rollback —
   соединение возвращается в пул.
4. **M4**: DTO/тип `workingHours` → массив окон; dict-формат трактуется как 24/7;
   SQL-алиасы `key`/`value`/`entry` (`window` — зарезервированное слово PG).
5. **M5**: customerId в уведомлении резолвится из заказа по `vars.orderId`
   (`order-customer.ts`); побочный эффект — push `status_changed`/`payment.paid`
   для клиентских заказов теперь доставляются; гостевой заказ → log + skip.
6. **M5.6**: `onceMatching` (predicate-ожидание) против stale-дренажа outbox;
   слушатели до цикла advance.
7. **L1**: модель пер-ping дедлайна; тик не считает пропуски (двойного счёта нет);
   детект мёртвого клиента ~20 с вместо ~45 с.
8. **L2**: proof владения по email (JWT `sub` ≠ `orders.customerId` — разные UUID;
   email платформы уникален, карточка заводится с тем же email); мёртвая
   customerUserId-проверка оставлена как запасная.
9. **L3**: scope — только `getOrder` (остальные эндпоинты → `null`, задокументировано).
10. **L4**: без кода — строка docs существовала (выполнена в составе M5).
11. **L5**: реализован (опциональный пункт), «Известные ограничения» не понадобились.

## Известные ограничения

- Нет новых. Существующие: 2 lint-warning в `scripts/backfill-stats.ts` (прежние,
  CLI-скрипт вне области задач); прямой PATCH COOKING→READY не закрывает позицию
  очереди (существующая семантика `updateStatus`; getOrder консистентен с бордом
  очереди — см. L3.md).