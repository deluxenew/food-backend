-- 004_category_product_icon.sql
-- Иконки категорий и товаров (задача A1): varchar(64), NULL (необязательные).
--
-- Раннер применяет файл КАЖДОЙ схеме тенанта (search_path[0] = tenant_{slug});
-- имена таблиц неквалифицированы. Провижининг новых тенантов
-- (tenant-schema.service.ts) читает тот же каталог — файл попадёт в новые схемы.
-- ADD COLUMN IF NOT EXISTS — повторный прогон идемпотентен.

ALTER TABLE categories ADD COLUMN IF NOT EXISTS icon varchar(64) NULL;
ALTER TABLE products  ADD COLUMN IF NOT EXISTS icon varchar(64) NULL;