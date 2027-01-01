-- 017_promo_usage_limit_check.sql — defense-in-depth инварианта лимита промокода (T01).
-- Атомарный условный UPDATE в createOrder закрывает гонку (used_count <= usage_limit
-- при любой конкуренции); CHECK-констрейнт страхует от прямых записей в обход сервиса.
-- Идемпотентно: DO $$ + проверка pg_constraint (повторный прогон раннера не падает).

-- Легаси-нарушения (гонка до фикса T01) запечатываются до добавления CHECK:
-- used_count — лишь счётчик использований; история погашений (promo_redemptions) не трогается.
UPDATE promo_codes
   SET used_count = LEAST(used_count, usage_limit)
 WHERE usage_limit IS NOT NULL
   AND used_count > usage_limit;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'promo_codes_usage_limit_check'
  ) THEN
    ALTER TABLE promo_codes
      ADD CONSTRAINT promo_codes_usage_limit_check
      CHECK (usage_limit IS NULL OR used_count <= usage_limit);
  END IF;
END $$;