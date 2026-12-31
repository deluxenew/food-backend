-- 015_tables_qr.sql — столы и QR-заказ (DINE_IN) для tenant-схемы.

CREATE TABLE IF NOT EXISTS tables (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  label varchar(40) NOT NULL,
  qr_token varchar(64) NOT NULL,
  seats integer,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tables_tenant_label_uq UNIQUE (tenant_id, label),
  CONSTRAINT tables_qr_token_uq UNIQUE (qr_token)
);

-- Заказ за столом: ссылка на стол (тип заказа DINE_IN уже в enum order_type).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS table_id uuid;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS table_label varchar(40);

CREATE INDEX IF NOT EXISTS idx_tables_tenant_active ON tables (tenant_id, active);
