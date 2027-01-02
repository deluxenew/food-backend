-- 020_courier_sanctions.sql — K1: журнал блокировок/санкций курьеров.
-- Append-only история: открытая санкция (resolved_at NULL) закрывается
-- владельцем при unblock; сами строки не удаляются (retention: permanent).

CREATE TABLE IF NOT EXISTS courier_sanctions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  courier_id uuid NOT NULL REFERENCES couriers(id) ON DELETE CASCADE,
  -- Код санкции (MANUAL_BLOCK, в K5+ — AUTO_BLOCK_* и т.п.).
  code varchar(64) NOT NULL,
  reason text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz NULL,
  -- public.users.id владельца/менеджера, закрывшего санкцию (без FK:
  -- пользователь может быть удалён, журнал ответственности остаётся).
  resolved_by uuid NULL
);

CREATE INDEX IF NOT EXISTS courier_sanctions_courier_created_idx
  ON courier_sanctions (courier_id, created_at);

-- Поиск открытых санкций курьера (unblock) и выборки по тенанту.
CREATE INDEX IF NOT EXISTS courier_sanctions_open_idx
  ON courier_sanctions (courier_id)
  WHERE resolved_at IS NULL;
