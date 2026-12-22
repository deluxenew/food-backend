-- 012_storage_quota.sql — квота хранилища тенанта (фаза 5 «Биллинг и квоты»).
-- tenant_settings.max_storage_bytes — суммарный лимит живых файлов тенанта
-- (реестр files, файлы без deleted_at). По умолчанию 1 ГиБ (1073741824 байт).
-- Превышение при загрузке → 422 STORAGE_QUOTA_EXCEEDED; при достижении 90%
-- лимита — outbox-событие storage.quota_warning (telegram-уведомление владельцам).
-- IF NOT EXISTS — идемпотентно (повторный прогон раннера не падает).

ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS max_storage_bytes bigint NOT NULL DEFAULT 1073741824;