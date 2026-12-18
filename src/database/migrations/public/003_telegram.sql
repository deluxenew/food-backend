-- 003_telegram.sql — Telegram-канал уведомлений (R1.2a).
-- Применяется раннером db:migrate в поисковом пути public.
-- users.telegram_chat_id: привязанный chatId (NULL — не привязан; наружу не отдаётся).
-- telegram_link_tokens: одноразовые токены привязки (signed deep-link; jti в payload).
-- notification_log.event_id: идемпотентность telegram-процессора по событию outbox.

ALTER TABLE users ADD COLUMN IF NOT EXISTS telegram_chat_id varchar(64) NULL;

CREATE TABLE IF NOT EXISTS telegram_link_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  jti uuid NOT NULL UNIQUE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id uuid REFERENCES tenants(id) ON DELETE CASCADE,
  role varchar(32) NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS telegram_link_tokens_user_idx ON telegram_link_tokens (user_id, created_at);

ALTER TABLE notification_log ADD COLUMN IF NOT EXISTS event_id varchar(64) NULL;

CREATE UNIQUE INDEX IF NOT EXISTS notification_log_event_channel_idx
  ON notification_log (event_id, channel)
  WHERE event_id IS NOT NULL;
