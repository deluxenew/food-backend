-- 002_working_hours_array.sql
-- Перевод tenant_settings.working_hours из DICT-формата {mon:[{open,close}],...}
-- в МАССИВ окон [{day,open,close},...] (контракт чтения часов — api-contract.md
-- и src/modules/orders/working-hours.ts).
--
-- Применяется ТОЛЬКО к строкам, где jsonb_typeof(working_hours) = 'object' (dict).
-- Массивы и прочие типы НЕ трогаются — повторный прогон идемпотентен (массив
-- остаётся массивом, dict уже конвертирован).
-- Пустой dict {} → пустой массив [] (круглосуточно). Невалидные/не-массивные
-- значения дней отбрасываются (день без окон = не работает).
--
-- Раннер применяет файл КАЖДОЙ схеме тенанта (search_path[0] = tenant_{slug});
-- имя таблицы неквалифицировано.

UPDATE tenant_settings ts
SET working_hours = COALESCE(
  (
    SELECT jsonb_agg(
      jsonb_build_object('day', d.key) || w.entry
      ORDER BY d.key
    )
    FROM jsonb_each(ts.working_hours) AS d(key, value),
         LATERAL jsonb_array_elements(d.value) AS w(entry)
    WHERE jsonb_typeof(d.value) = 'array'
      AND jsonb_typeof(w.entry) = 'object'
  ),
  '[]'::jsonb
)
WHERE jsonb_typeof(ts.working_hours) = 'object';