-- 014_order_reviews.sql — отзывы клиентов о заказе/точке (tenant-схема).
-- Один отзыв на заказ; модерация через status; ответ владельца в reply.

CREATE TABLE IF NOT EXISTS order_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  order_id uuid NOT NULL,
  customer_id uuid,
  customer_name varchar(120),
  rating smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
  text text,
  photos jsonb NOT NULL DEFAULT '[]'::jsonb,
  reply text,
  status varchar(20) NOT NULL DEFAULT 'PUBLISHED'
    CHECK (status IN ('PENDING', 'PUBLISHED', 'HIDDEN')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_reviews_order_uq UNIQUE (tenant_id, order_id)
);

CREATE INDEX IF NOT EXISTS idx_order_reviews_tenant_created
  ON order_reviews (tenant_id, status, created_at DESC);
