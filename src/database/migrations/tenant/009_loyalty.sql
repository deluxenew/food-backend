-- 009_loyalty.sql — лояльность (R2.1a), tenant-схема.
-- Баллы «1 балл = 1 ₽»: настройки % начисления и лимита списания в tenant_settings,
-- баланс на карточку клиента + неизменяемый ledger операций.
-- Начисление идёт по outbox-событию COMPLETED; UNIQUE(order_id, type) для EARN
-- делает повторную обработку идемпотентной.

ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS loyalty_settings jsonb NOT NULL
  DEFAULT '{"enabled":true,"earnPercent":5,"maxRedeemPercent":50}'::jsonb;

CREATE TABLE IF NOT EXISTS loyalty_accounts (
  customer_id uuid PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
  balance_points bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS loyalty_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  order_id uuid,
  type varchar(16) NOT NULL,
  points bigint NOT NULL,
  balance_after bigint NOT NULL,
  comment varchar(200),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Один EARN на заказ: повторный драйн outbox не начисляет дважды.
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_transactions_earn_order_key
  ON loyalty_transactions (order_id, type) WHERE type = 'EARN';

CREATE INDEX IF NOT EXISTS loyalty_transactions_customer_idx
  ON loyalty_transactions (customer_id, created_at DESC);
