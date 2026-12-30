-- 008_tenant_address.sql — адрес точки для публичного каталога/поиска
-- (GET /tenants). Применяется раннером db:migrate в search_path public.
-- NULL — адрес не задан; поиск каталога матчит name/slug/address.

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS address varchar(300) NULL;
