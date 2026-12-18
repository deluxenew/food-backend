-- 006_cancel_window.sql — окно отмены заказа клиентом (R1.5a), tenant-схема.
-- search_path[0] = tenant_{slug}; имена неквалифицированы.
-- jsonb {"cancelWindowMin": 5} — значение по умолчанию (минуты);
-- NULL/отсутствующее поле → 5 минут (см. common helper).

ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS cancel_settings jsonb NOT NULL DEFAULT '{"cancelWindowMin":5}'::jsonb;
