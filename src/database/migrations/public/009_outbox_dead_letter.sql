-- 009_outbox_dead_letter.sql — T08: dead-letter для outbox (head-of-line blocking).
-- Применяется раннером db:migrate в search_path public; идемпотентна (IF NOT EXISTS).
--
-- attempts/last_error — учёт попыток обработки и последняя ошибка события.
-- status 'pending'|'dead': «ядовитое» событие после OUTBOX_MAX_ATTEMPTS попыток
-- помечается dead и пропускается диспетчером (цикл не останавливается);
-- разбор/реплей: UPDATE outbox_events SET status='pending', attempts=0,
-- last_error=NULL, dispatched_at=NULL WHERE id=...

ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS last_error text NULL;
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS status varchar(20) NOT NULL DEFAULT 'pending';