-- 008_drop_courier_locations.sql — отказ от персистентной геопозиции (R1.1c, Prompts 18).
-- Последняя точка хранится только в Redis (TTL 120 с): история трека не пишется
-- и не попадает в бэккапы tenant-схемы. Миграция 007 удаляется идемпотентно.

DROP TABLE IF EXISTS courier_locations;
