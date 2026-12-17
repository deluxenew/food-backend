-- 003_courier_rating.sql
-- Рейтинг курьера: оценки клиентов (по одной на доставку) + ручная коррекция
-- владельца точки. Отображаемый рейтинг = COALESCE(ручная коррекция, AVG оценок)
-- — считается запросом, денормализация не нужна.
--
-- Раннер применяет файл к КАЖДОЙ схеме тенанта (search_path[0] = tenant_{slug});
-- имена таблиц неквалифицированы. Повторный прогон идемпотентен.

ALTER TABLE couriers
  ADD COLUMN IF NOT EXISTS rating_override_hundredths integer;

CREATE TABLE IF NOT EXISTS courier_ratings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  delivery_id uuid NOT NULL REFERENCES delivery_orders(id),
  stars integer NOT NULL CHECK (stars >= 1 AND stars <= 5),
  customer_phone varchar(32),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Одна оценка на доставку (защита от повторной оценки).
  CONSTRAINT courier_ratings_delivery_unique UNIQUE (delivery_id)
);

CREATE INDEX IF NOT EXISTS courier_ratings_tenant_idx ON courier_ratings (tenant_id);