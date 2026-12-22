-- 010_payments_idempotency_unique.sql — S2: уникальность idempotency_key в тенанте.
-- Закрывает race check-then-insert: два конкурентных POST /payments с одним ключом
-- раньше создавали два интента; теперь второй получает unique-violation (23505)
-- и сервис возвращает уже созданный интент.
-- IF NOT EXISTS — идемпотентно (повторный прогон раннера не падает).

CREATE UNIQUE INDEX IF NOT EXISTS payments_tenant_idempotency_idx
  ON payments (tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
