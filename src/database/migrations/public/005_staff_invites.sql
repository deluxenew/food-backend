-- 005_staff_invites.sql — приглашения сотрудников тенанта (R1.3a).
-- Применяется раннером db:migrate в поисковом пути public.
-- Код в БД только hash (sha256+salt); OWNER не выдаётся инвайтом.

CREATE TABLE IF NOT EXISTS staff_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email varchar(200) NULL,
  phone varchar(32) NULL,
  role varchar(32) NOT NULL,
  code_hash varchar(64) NOT NULL,
  code_salt varchar(64) NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz NULL,
  invited_by uuid NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS staff_invites_tenant_created_idx ON staff_invites (tenant_id, created_at DESC);
