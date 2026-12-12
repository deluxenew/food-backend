-- 000_init.sql — шаблон тенантовой схемы (tenant_{slug}).
-- Раннер применяет файл КАЖДОЙ схеме тенанта: SQL неквалифицирован,
-- раннер ставит SET LOCAL search_path TO "<tenant_schema>", public.
-- FK на public.users квалифицирован явно.

CREATE TYPE order_status AS ENUM ('CREATED', 'CONFIRMED', 'COOKING', 'READY', 'DELIVERING', 'COMPLETED', 'CANCELLED');
CREATE TYPE order_type AS ENUM ('DINE_IN', 'TAKEAWAY', 'DELIVERY');
CREATE TYPE payment_method AS ENUM ('CASH', 'CARD', 'ONLINE');
CREATE TYPE payment_status AS ENUM ('PENDING', 'PAID', 'FAILED', 'REFUNDED');
CREATE TYPE station_type AS ENUM ('GRILL', 'ASSEMBLY', 'PACKING', 'CUSTOM');
CREATE TYPE courier_status AS ENUM ('AVAILABLE', 'DELIVERING', 'OFFLINE');
CREATE TYPE delivery_status AS ENUM ('WAITING', 'ASSIGNED', 'PICKED_UP', 'DELIVERING', 'DELIVERED', 'CANCELLED');

CREATE TABLE tenant_settings (
  tenant_id uuid PRIMARY KEY,
  logo_url varchar(500),
  colors jsonb NOT NULL DEFAULT '{}'::jsonb,
  working_hours jsonb NOT NULL DEFAULT '{}'::jsonb,
  delivery_zone jsonb,
  delivery_base_fee_kopecks bigint NOT NULL DEFAULT 0,
  delivery_per_km_kopecks bigint NOT NULL DEFAULT 0,
  min_order_kopecks bigint NOT NULL DEFAULT 0,
  currency varchar(3) NOT NULL DEFAULT 'RUB',
  timezone varchar(50) NOT NULL DEFAULT 'Europe/Moscow',
  accepts_orders boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  name varchar(200) NOT NULL,
  slug varchar(100) NOT NULL,
  description text,
  sort_order integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  parent_id uuid,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, slug)
);

CREATE TABLE products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  category_id uuid NOT NULL REFERENCES categories(id),
  name varchar(200) NOT NULL,
  slug varchar(100) NOT NULL,
  description text,
  price_kopecks bigint NOT NULL CHECK (price_kopecks >= 0),
  old_price_kopecks bigint,
  image_url varchar(500),
  is_available boolean NOT NULL DEFAULT true,
  preparation_time_min integer NOT NULL DEFAULT 10,
  weight_grams integer,
  calories integer,
  tags text[] NOT NULL DEFAULT '{}',
  sort_order integer NOT NULL DEFAULT 0,
  version integer NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, slug)
);
CREATE INDEX products_tenant_category_idx ON products (tenant_id, category_id);

CREATE TABLE product_modifiers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  name varchar(100) NOT NULL,
  is_required boolean NOT NULL DEFAULT false,
  max_select integer NOT NULL DEFAULT 1,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE modifier_options (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  modifier_id uuid NOT NULL REFERENCES product_modifiers(id) ON DELETE CASCADE,
  name varchar(100) NOT NULL,
  price_delta_kopecks bigint NOT NULL DEFAULT 0,
  is_default boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  name varchar(200) NOT NULL,
  phone varchar(32) NOT NULL,
  email varchar(200),
  addresses jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_order_at timestamptz,
  orders_count integer NOT NULL DEFAULT 0,
  total_spent_kopecks bigint NOT NULL DEFAULT 0,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, phone)
);

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  order_number integer NOT NULL,
  customer_id uuid REFERENCES customers(id),
  status order_status NOT NULL DEFAULT 'CREATED',
  order_type order_type NOT NULL,
  subtotal_kopecks bigint NOT NULL,
  discount_kopecks bigint NOT NULL DEFAULT 0,
  delivery_fee_kopecks bigint NOT NULL DEFAULT 0,
  total_kopecks bigint NOT NULL,
  comment text,
  delivery_address jsonb,
  customer_access_token varchar(64) NOT NULL,
  version integer NOT NULL DEFAULT 1,
  confirmed_at timestamptz,
  cooking_at timestamptz,
  ready_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  cancel_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, order_number)
);
CREATE INDEX orders_tenant_status_created_idx ON orders (tenant_id, status, created_at DESC);

CREATE TABLE order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id uuid REFERENCES products(id),
  product_name_snapshot varchar(200) NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price_kopecks_snapshot bigint NOT NULL,
  modifiers jsonb NOT NULL DEFAULT '[]'::jsonb,
  total_price_kopecks bigint NOT NULL,
  comment varchar(300),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  order_id uuid REFERENCES orders(id),
  invoice_id uuid,
  method payment_method NOT NULL,
  status payment_status NOT NULL DEFAULT 'PENDING',
  amount_kopecks bigint NOT NULL,
  provider varchar(50) NOT NULL DEFAULT 'mock',
  provider_payment_id varchar(120),
  idempotency_key varchar(128),
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_tenant_created_idx ON payments (tenant_id, created_at);
CREATE UNIQUE INDEX payments_provider_payment_idx ON payments (provider, provider_payment_id) WHERE provider_payment_id IS NOT NULL;

CREATE TABLE stations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  name varchar(100) NOT NULL,
  type station_type NOT NULL,
  capacity integer NOT NULL DEFAULT 3,
  is_active boolean NOT NULL DEFAULT true,
  step_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE queue_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  order_id uuid NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  station_id uuid REFERENCES stations(id),
  priority integer NOT NULL DEFAULT 3 CHECK (priority >= 1 AND priority <= 5),
  position integer NOT NULL,
  estimated_minutes integer NOT NULL DEFAULT 0,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX queue_items_tenant_position_idx ON queue_items (tenant_id, position);

CREATE TABLE couriers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid REFERENCES public.users(id),
  name varchar(200) NOT NULL,
  phone varchar(32) NOT NULL,
  status courier_status NOT NULL DEFAULT 'AVAILABLE',
  current_order_id uuid,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE delivery_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  order_id uuid NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  courier_id uuid REFERENCES couriers(id),
  status delivery_status NOT NULL DEFAULT 'WAITING',
  pickup_address jsonb NOT NULL DEFAULT '{}'::jsonb,
  delivery_address jsonb NOT NULL DEFAULT '{}'::jsonb,
  distance_meters integer,
  estimated_minutes integer,
  actual_minutes integer,
  fee_kopecks bigint NOT NULL DEFAULT 0,
  assigned_at timestamptz,
  picked_up_at timestamptz,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE order_stats_daily (
  tenant_id uuid NOT NULL,
  date date NOT NULL,
  order_count integer NOT NULL DEFAULT 0,
  revenue_kopecks bigint NOT NULL DEFAULT 0,
  avg_check_kopecks bigint NOT NULL DEFAULT 0,
  cancelled_count integer NOT NULL DEFAULT 0,
  avg_cooking_minutes integer NOT NULL DEFAULT 0,
  top_products jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, date)
);

CREATE TABLE ad_stats_daily (
  tenant_id uuid NOT NULL,
  date date NOT NULL,
  campaign_id uuid NOT NULL,
  impressions integer NOT NULL DEFAULT 0,
  clicks integer NOT NULL DEFAULT 0,
  ctr numeric(5,2) NOT NULL DEFAULT 0,
  conversions integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, date, campaign_id)
);

CREATE TABLE order_number_seq (
  tenant_id uuid PRIMARY KEY,
  last_number integer NOT NULL DEFAULT 0
);