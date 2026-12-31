-- 013_promotions.sql — промо-акции, коды и погашения (tenant-схема).
-- Скидка считается в заказах; промо-модуль — источник правил и валидации.

CREATE TABLE IF NOT EXISTS promotions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  name varchar(120) NOT NULL,
  -- PERCENT: value — процент (1..100); FIXED: value в копейках;
  -- FREE_DELIVERY: value не используется (скидка = стоимость доставки).
  type varchar(20) NOT NULL CHECK (type IN ('PERCENT', 'FIXED', 'FREE_DELIVERY')),
  value integer NOT NULL DEFAULT 0,
  min_order_kopecks bigint NOT NULL DEFAULT 0,
  max_discount_kopecks bigint,
  starts_at timestamptz,
  ends_at timestamptz,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS promo_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  promotion_id uuid NOT NULL REFERENCES promotions(id) ON DELETE CASCADE,
  code varchar(40) NOT NULL,
  usage_limit integer,
  used_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT promo_codes_tenant_code_uq UNIQUE (tenant_id, code)
);

CREATE TABLE IF NOT EXISTS promo_redemptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  promo_code_id uuid NOT NULL REFERENCES promo_codes(id) ON DELETE CASCADE,
  order_id uuid,
  customer_id uuid,
  discount_kopecks bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_promo_codes_lookup ON promo_codes (tenant_id, code);
CREATE INDEX IF NOT EXISTS idx_promo_redemptions_code ON promo_redemptions (promo_code_id);
