-- 002_user_avatar.sql — avatar_url public.users (аватар пользователя, O1).
-- Применяется раннером db:migrate в поисковом пути public.
-- NULL — аватар не загружен; строка — URL вида /uploads/avatars/<userId>.<ext>.

ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url varchar(500) NULL;
