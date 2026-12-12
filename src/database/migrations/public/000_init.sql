-- 000_init.sql — публичная (платформенная) схема.
-- Применяется раннером db:migrate в поисковом пути public.

CREATE TYPE tenant_plan AS ENUM ('FREE', 'BASIC', 'BUSINESS', 'PREMIUM');
CREATE TYPE tenant_status AS ENUM ('ACTIVE', 'SUSPENDED', 'CANCELLED');
CREATE TYPE user_role AS ENUM ('SUPER_ADMIN', 'TENANT_OWNER', 'MANAGER', 'STAFF', 'COURIER', 'CUSTOMER');
CREATE TYPE subscription_status AS ENUM ('ACTIVE', 'PAST_DUE', 'CANCELLED');
CREATE TYPE invoice_status AS ENUM ('PENDING', 'PAID', 'VOID');
CREATE TYPE ad_type AS ENUM ('BANNER', 'POPUP', 'PUSH');
CREATE TYPE ad_placement AS ENUM ('MENU_BOTTOM', 'CART', 'ORDER_STATUS', 'PROMO_PAGE');
CREATE TYPE notification_status AS ENUM ('QUEUED', 'SENT', 'DELIVERED', 'FAILED');

CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug varchar(64) NOT NULL UNIQUE,
  schema_name varchar(64) NOT NULL UNIQUE,
  name varchar(200) NOT NULL,
  legal_name varchar(200),
  phone varchar(32),
  email varchar(200),
  plan tenant_plan NOT NULL DEFAULT 'FREE',
  status tenant_status NOT NULL DEFAULT 'ACTIVE',
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email varchar(200) UNIQUE,
  phone varchar(32) UNIQUE,
  password_hash varchar(200),
  name varchar(200) NOT NULL,
  role user_role NOT NULL,
  tenant_id uuid REFERENCES tenants(id) ON DELETE SET NULL,
  is_active boolean NOT NULL DEFAULT true,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((role = 'SUPER_ADMIN' AND tenant_id IS NULL) OR (role <> 'SUPER_ADMIN' AND tenant_id IS NOT NULL))
);

CREATE TABLE refresh_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash varchar(64) NOT NULL UNIQUE,
  family_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  replaced_by uuid,
  user_agent varchar(300),
  ip inet,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refresh_tokens_family_idx ON refresh_tokens (family_id);
CREATE INDEX refresh_tokens_user_idx ON refresh_tokens (user_id);

CREATE TABLE subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  plan tenant_plan NOT NULL,
  amount_kopecks bigint NOT NULL,
  status subscription_status NOT NULL DEFAULT 'ACTIVE',
  current_period_end timestamptz NOT NULL,
  next_billing_at timestamptz NOT NULL,
  grace_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  subscription_id uuid REFERENCES subscriptions(id) ON DELETE SET NULL,
  amount_kopecks bigint NOT NULL,
  status invoice_status NOT NULL DEFAULT 'PENDING',
  provider varchar(50) NOT NULL DEFAULT 'mock',
  provider_invoice_id varchar(120),
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invoices_tenant_idx ON invoices (tenant_id, created_at DESC);

CREATE TABLE ad_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid REFERENCES tenants(id) ON DELETE CASCADE,
  name varchar(200) NOT NULL,
  type ad_type NOT NULL,
  placement ad_placement NOT NULL,
  targeting jsonb NOT NULL DEFAULT '{}'::jsonb,
  starts_at timestamptz,
  ends_at timestamptz,
  is_active boolean NOT NULL DEFAULT true,
  priority integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ad_campaigns_active_idx ON ad_campaigns (is_active, placement);

CREATE TABLE ad_creatives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES ad_campaigns(id) ON DELETE CASCADE,
  title varchar(200) NOT NULL,
  description varchar(500),
  image_url varchar(500),
  cta_text varchar(100),
  cta_url varchar(500),
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ad_impressions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  creative_id uuid NOT NULL REFERENCES ad_creatives(id) ON DELETE CASCADE,
  campaign_id uuid NOT NULL REFERENCES ad_campaigns(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id varchar(120) NOT NULL,
  customer_id uuid,
  user_agent varchar(300),
  ip inet,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ad_impressions_campaign_created_idx ON ad_impressions (campaign_id, created_at);
CREATE INDEX ad_impressions_tenant_created_idx ON ad_impressions (tenant_id, created_at);
CREATE INDEX ad_impressions_session_idx ON ad_impressions (session_id, created_at);

CREATE TABLE ad_clicks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  creative_id uuid NOT NULL REFERENCES ad_creatives(id) ON DELETE CASCADE,
  campaign_id uuid NOT NULL REFERENCES ad_campaigns(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id varchar(120) NOT NULL,
  customer_id uuid,
  user_agent varchar(300),
  ip inet,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ad_clicks_campaign_created_idx ON ad_clicks (campaign_id, created_at);
CREATE INDEX ad_clicks_tenant_created_idx ON ad_clicks (tenant_id, created_at);
CREATE INDEX ad_clicks_session_idx ON ad_clicks (session_id, created_at);

CREATE TABLE notification_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug varchar(100) NOT NULL UNIQUE,
  title_template text NOT NULL,
  body_template text NOT NULL,
  channels text[] NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE notification_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id uuid,
  user_id uuid,
  template_slug varchar(100) NOT NULL,
  channel varchar(20) NOT NULL,
  status notification_status NOT NULL DEFAULT 'QUEUED',
  provider_message_id varchar(200),
  error text,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notification_log_tenant_created_idx ON notification_log (tenant_id, created_at);

CREATE TABLE push_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id uuid,
  user_id uuid,
  endpoint varchar(1000) NOT NULL UNIQUE,
  p256dh varchar(500) NOT NULL,
  auth varchar(500) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz
);

CREATE TABLE audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid REFERENCES tenants(id) ON DELETE SET NULL,
  user_id uuid,
  action varchar(200) NOT NULL,
  entity_type varchar(100) NOT NULL,
  entity_id varchar(64),
  changes jsonb NOT NULL DEFAULT '{}'::jsonb,
  request_id varchar(64),
  ip varchar(64),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_tenant_created_idx ON audit_logs (tenant_id, created_at DESC);

CREATE SEQUENCE outbox_sequence_seq;

CREATE TABLE outbox_events (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  tenant_id uuid,
  event_type varchar(100) NOT NULL,
  aggregate_type varchar(50) NOT NULL,
  aggregate_id varchar(64) NOT NULL,
  payload jsonb NOT NULL,
  sequence bigint NOT NULL DEFAULT nextval('outbox_sequence_seq'),
  dispatched_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_events_undispatched_idx ON outbox_events (sequence) WHERE dispatched_at IS NULL;

CREATE TABLE idempotency_keys (
  key varchar(300) PRIMARY KEY,
  request_hash varchar(64) NOT NULL,
  response_status integer,
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX idempotency_keys_expires_idx ON idempotency_keys (expires_at);