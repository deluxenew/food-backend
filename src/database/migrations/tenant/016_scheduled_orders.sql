-- 016_scheduled_orders.sql — предзаказ ко времени (scheduled orders).
-- NULL = заказ «как можно скорее»; иначе — желаемое время выдачи/доставки.

ALTER TABLE orders ADD COLUMN IF NOT EXISTS scheduled_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_orders_scheduled
  ON orders (tenant_id, scheduled_at)
  WHERE scheduled_at IS NOT NULL;
