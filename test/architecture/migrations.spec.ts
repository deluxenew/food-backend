/**
 * Миграции tenant-схемы: конвенция нумерации и паритет с drizzle-схемами.
 *
 * Проверка 1: файлы tenant-миграций нумеруются последовательно (NNN_имя.sql),
 *   без пропусков и дублей — раннер сортирует по имени, разрыв ломает порядок.
 * Проверка 2: миграция 004 (icon категорий/товаров) идемпотентна
 *   (ADD COLUMN IF NOT EXISTS) и объявляет varchar(64) NULL в обеих таблицах.
 * Проверка 3: drizzle-схемы categories/products зеркалят миграцию — колонка
 *   icon: varchar('icon', { length: 64 }) без notNull (статический анализ текста).
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATIONS_DIR = path.join(ROOT, 'src', 'database', 'migrations', 'tenant');
const SCHEMA_DIR = path.join(ROOT, 'src', 'database', 'schema', 'tenant');

describe('tenant-миграции', () => {
  it('нумерация последовательная: NNN_имя.sql, без пропусков и дублей', async () => {
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
    expect(files.length).toBeGreaterThan(0);

    const numbers: number[] = [];
    for (const file of files) {
      const match = /^(\d{3})_[a-z0-9_]+\.sql$/.exec(file);
      expect(match, `имя миграции ${file} не по конвенции NNN_имя.sql`).not.toBeNull();
      numbers.push(Number(match![1]));
    }
    expect(new Set(numbers).size, 'дубли номеров миграций').toBe(numbers.length);
    for (let i = 0; i < numbers.length; i += 1) {
      expect(numbers[i], `пропуск в нумерации на позиции ${i}`).toBe(i);
    }
  });

  it('004_category_product_icon: идемпотентный ALTER icon в categories и products', async () => {
    const sql = await readFile(path.join(MIGRATIONS_DIR, '004_category_product_icon.sql'), 'utf8');
    // ADD COLUMN IF NOT EXISTS — повторный прогон не падает.
    expect(sql).toMatch(/ALTER TABLE categories ADD COLUMN IF NOT EXISTS icon varchar\(64\) NULL;/);
    expect(sql).toMatch(/ALTER TABLE products\s+ADD COLUMN IF NOT EXISTS icon varchar\(64\) NULL;/);
    // Имя файла конвенции раннера (NNN_имя.sql) — дубль явной проверки.
    expect(/^004_[a-z0-9_]+\.sql$/.test('004_category_product_icon.sql')).toBe(true);
  });

  it('drizzle-схемы categories/products содержат icon varchar(64) nullable', async () => {
    for (const [file, tableName] of [
      ['categories.ts', 'categories'],
      ['products.ts', 'products'],
    ] as const) {
      const source = await readFile(path.join(SCHEMA_DIR, file), 'utf8');
      // Колонка объявлена точно как в миграции: varchar(64), без notNull.
      expect(source, `${tableName}: icon в drizzle-схеме`).toMatch(/icon: varchar\('icon', \{ length: 64 \}\)(?!\.notNull)/);
    }
  });
});