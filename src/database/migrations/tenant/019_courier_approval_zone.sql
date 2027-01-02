-- 019_courier_approval_zone.sql — K1 «Ответственная доставка»:
-- допуск курьера (approval), готовность и рабочая зона, транспорт, оферта.
-- Всё идемпотентно: повторный прогон файла не должен падать
-- (runner сам не применяет файл дважды, но ручной прогон/переезд схем возможен).

-- Новые enum-типы создаём в ТЕКУЩЕЙ tenant-схеме (current_schema = schema тенанта
-- в search_path). Проверяем именно namespace текущей схемы, а не глобальный
-- pg_type: в разных tenant_* схемах enum с одинаковым именем существует отдельно.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'courier_approval' AND n.nspname = current_schema()
  ) THEN
    CREATE TYPE courier_approval AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'BLOCKED');
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'transport_type' AND n.nspname = current_schema()
  ) THEN
    CREATE TYPE transport_type AS ENUM ('FOOT', 'BICYCLE', 'CAR');
  END IF;
END $$;

ALTER TABLE couriers ADD COLUMN IF NOT EXISTS approval courier_approval NOT NULL DEFAULT 'PENDING';
ALTER TABLE couriers ADD COLUMN IF NOT EXISTS work_ready boolean NOT NULL DEFAULT false;
ALTER TABLE couriers ADD COLUMN IF NOT EXISTS work_zone jsonb NULL;
ALTER TABLE couriers ADD COLUMN IF NOT EXISTS transport_type transport_type NOT NULL DEFAULT 'FOOT';
ALTER TABLE couriers ADD COLUMN IF NOT EXISTS agreement_version varchar(16) NULL;
ALTER TABLE couriers ADD COLUMN IF NOT EXISTS agreed_at timestamptz NULL;
ALTER TABLE couriers ADD COLUMN IF NOT EXISTS approved_by uuid NULL;
ALTER TABLE couriers ADD COLUMN IF NOT EXISTS approved_at timestamptz NULL;
ALTER TABLE couriers ADD COLUMN IF NOT EXISTS blocked_reason text NULL;
ALTER TABLE couriers ADD COLUMN IF NOT EXISTS zone_updated_at timestamptz NULL;

-- БЭКФИЛЛ: все курьеры, существовавшие до K1 (сид/e2e/боевые), считаются
-- уже допущенными. Default 'PENDING' остаётся для НОВЫХ саморегистраций.
-- Важно: файл применяется ровно один раз на схему (schema_migrations), поэтому
-- этот UPDATE не разаппрувливает новых PENDING-курьеров при повторных миграциях.
UPDATE couriers SET approval = 'APPROVED' WHERE approval = 'PENDING';
