-- 005_customer_favorites.sql — избранное клиента (R1.4b), tenant-схема.
-- Раннер применяет файл КАЖДОЙ схеме тенанта; имена неквалифицированы
-- (search_path[0] = tenant_{slug}). UNIQUE по (customer, product) — дубли идемпотентны.

CREATE TABLE IF NOT EXISTS customer_favorites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  product_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_favorites_customer_product_key UNIQUE (customer_id, product_id)
);

CREATE INDEX IF NOT EXISTS customer_favorites_customer_idx ON customer_favorites (customer_id, created_at DESC);
