# B — зомби-позиция очереди при ручном PATCH `COOKING→READY`

Коммит: `dbadaa6`.

## Суть
`advance` после последней станции закрывал позицию очереди, но ручной
`PATCH /orders/:id/status {status:'READY'}` — нет: готовый заказ оставался в
очереди (борд и `getOrder` показывали позицию). Позиция теперь закрывается обоими
путями эквивалентно.

## Изменения (файлы)
- `src/modules/orders/orders.service.ts` — `updateStatus`:
  - `'READY'` добавлен в список переходов, берущих tenant-лок очереди
    (deadlock-free порядок локов сохранён);
  - ветка `READY`: закрытие активной позиции тем же паттерном, что COMPLETED —
    `update queueItems set completedAt = now() where orderId = $1 and
    completedAt IS NULL ... returning id`; при `closed.length > 0` →
    `emitQueueUpdated` в той же транзакции (outbox `queue.updated`).
  - Delivery/платежи на READY **не трогаются** (это семантика COMPLETED).
- `test/e2e/queue-ready.e2e-spec.ts` — **T5**: createOrder→CONFIRMED→COOKING →
  позиция активна; счётчик ВСЕХ `queue.updated` до PATCH; ручной PATCH READY →
  борд не содержит заказ, `getOrder` → `queuePosition/estimatedMinutes = null`,
  outbox `queue.updated` +1 в той же транзакции.
- `docs/api-contract.md` — секция очереди: ручной PATCH READY закрывает позицию
  так же, как финальный advance; side-эффекты эквивалентны; delivery/платежи не
  трогаются.
- `docs/reports/FINAL.md` — «Известные ограничения»: пункт про PATCH
  COOKING→READY убран (замена — «исправлено в пакете B»).
- `docs/reports/L3.md` — пометка в «Осознанные отклонения»: историческая
  констатация дополнена «(Исправлено в пакете B — см. B.md)».

## Миграции
Не потребовались.

## Тесты и прогоны
- queue-ready 5/5 (T5 новый); realtime-isolation 8/8 без регрессий (T3
  получает `queue.updated`, но в гостевую order-комнату оно не fan-out'ится);
- гейты: lint/typecheck/build/unit 105/105 — зелёные.

## Осознанные отклонения
Нет — реализовано по спецификации. Существующие тесты не менялись (T3/T4
регрессий не показали: advance-путь не затронут, COMPLETED-ветка не тронута).