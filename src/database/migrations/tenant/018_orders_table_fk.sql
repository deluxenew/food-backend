-- 018_orders_table_fk.sql — T06: FK orders.table_id → tables.id (ON DELETE SET NULL).
-- Миграция 015 добавила table_id uuid без REFERENCES: заказ мог ссылаться на
-- несуществующий/чужой стол. Здесь: (1) занулить висячие ссылки, (2) добавить FK.
-- Идемпотентно: UPDATE безопасен при повторе; FK — через DO $$ + pg_constraint
-- (повторный прогон раннера не падает).

-- 1) Висячие ссылки (стол удалён/никогда не существовал) → NULL.
UPDATE orders
   SET table_id = NULL
 WHERE table_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM tables t WHERE t.id = orders.table_id);

-- 2) FK с ON DELETE SET NULL: удаление стола не ломает историю заказов.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'orders_table_id_fk'
  ) THEN
    ALTER TABLE orders
      ADD CONSTRAINT orders_table_id_fk
      FOREIGN KEY (table_id) REFERENCES tables(id) ON DELETE SET NULL;
  END IF;
END $$;