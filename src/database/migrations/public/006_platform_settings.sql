-- 006_platform_settings.sql — глобальные настройки платформы (B-SA3).
-- Применяется раннером db:migrate в поисковом пути public.
-- Тип значения задается реестром zod по ключу (dto/platform-settings.dto.ts);
-- сид зеркалиет встроенные цены тарифов (DEFAULT_PLAN_PRICES).

CREATE TABLE IF NOT EXISTS platform_settings (
  key varchar(64) PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NULL REFERENCES users(id) ON DELETE SET NULL
);

INSERT INTO platform_settings (key, value) VALUES
  ('billing.currency', '"RUB"'),
  ('billing.plans', '{"FREE":0,"BASIC":99000,"BUSINESS":249000,"PREMIUM":499000}'),
  ('feature_flags', '{}')
ON CONFLICT (key) DO NOTHING;