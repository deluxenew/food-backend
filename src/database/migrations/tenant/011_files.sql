-- 011_files.sql — хранилище файлов тенанта (менеджер файлов, фазы «Файлы в облаке»).
-- Реестр загруженных файлов: key — путь в провайдере хранилища
-- (tenant-<tenantId>/<category>/<uuid>.<ext>), url — публичный URL.
-- category — enum-строка (CHECK); soft-delete через deleted_at (физическое
-- удаление из облака — асинхронно, outbox-событие file.deleted).
-- IF NOT EXISTS — идемпотентно (повторный прогон раннера не падает).

CREATE TABLE IF NOT EXISTS files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  category varchar(20) NOT NULL CHECK (category IN ('menu', 'avatar', 'logo', 'banner', 'other')),
  key varchar(500) NOT NULL,
  original_name varchar(255),
  content_type varchar(100) NOT NULL,
  size_bytes bigint NOT NULL,
  url varchar(1000) NOT NULL,
  created_by uuid,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Ключ уникален глобально: префикс tenant-<tenantId>/ уже изолирует тенанта.
CREATE UNIQUE INDEX IF NOT EXISTS files_key_idx ON files (key);
-- Выборки менеджера файлов — только по живым (не удалённым) файлам.
CREATE INDEX IF NOT EXISTS files_tenant_created_idx
  ON files (tenant_id, created_at DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS files_tenant_category_idx
  ON files (tenant_id, category)
  WHERE deleted_at IS NULL;