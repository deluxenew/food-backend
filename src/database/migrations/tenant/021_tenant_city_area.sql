-- 021_tenant_city_area.sql — K1: полигон города/зоны работы точки
-- (GeoJSON Polygon). Используется для проверки рабочей зоны курьера:
-- зона курьера должна пересекаться с городом (если city_area задан).
-- NULL — ограничение города не задано (проверка пропускается).

ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS city_area jsonb NULL;
