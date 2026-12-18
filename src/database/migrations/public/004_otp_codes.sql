-- 004_otp_codes.sql — одноразовые коды входа клиента (R1.2b, OTP вместо customer-entry).
-- Применяется раннером db:migrate в поисковом пути public.
-- code_hash — sha256(salt:code); открытый код в БД не хранится.

CREATE TABLE IF NOT EXISTS otp_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  identifier varchar(200) NOT NULL,
  code_hash varchar(64) NOT NULL,
  code_salt varchar(64) NOT NULL,
  channel varchar(20) NOT NULL,
  purpose varchar(32) NOT NULL DEFAULT 'customer_entry',
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  consumed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS otp_codes_identifier_purpose_idx
  ON otp_codes (identifier, purpose, created_at DESC);
