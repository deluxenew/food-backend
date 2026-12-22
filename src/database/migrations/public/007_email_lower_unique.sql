-- 007_email_lower_unique.sql — S12: регистронезависимая уникальность email.
-- Все новые email нормализуются на уровне DTO (trim + lowercase, common/dto/email.ts),
-- поиск — регистронезависимый (UsersRepository.findByEmail через lower()).
-- Index по lower(email) закрывает: (1) гонку «John@x» vs «john@x» при одновременной
-- регистрации (колонный UNIQUE их не видит — строки разные); (2) легаси-строки в
-- смешанном регистре. Колонный UNIQUE из 000_init оставлен (слабее, не конфликтует).
-- IF NOT EXISTS — идемпотентно (повторный прогон раннера не падает).

CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_unique
  ON public.users (lower(email))
  WHERE email IS NOT NULL;