-- 007_courier_locations.sql — живая геопозиция курьера (R1.1c), tenant-схема.
-- Раннер применяет файл КАЖДОЙ схеме тенанта; имена неквалифицированы
-- (search_path[0] = tenant_{slug}). Одна строка на доставку (upsert),
-- order_id уникален для быстрого публичного чтения позиции по заказу.

CREATE TABLE IF NOT EXISTS courier_locations (
  delivery_id uuid PRIMARY KEY REFERENCES delivery_orders(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL,
  order_id uuid NOT NULL UNIQUE,
  lat double precision NOT NULL,
  lon double precision NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS courier_locations_tenant_idx ON courier_locations (tenant_id, recorded_at DESC);
