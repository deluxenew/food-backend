/**
 * Архитектурная граница хранилища (фазы «Файлы в облаке»).
 *
 * Правило: контроллеры (src/modules, *.controller.ts) НЕ импортируют
 * src/common/storage/** (StorageModule/провайдеры/StorageProvider).
 * Доступ к хранилищу — только через DI-сервисы (FilesService, MenuUploadService,
 * AvatarUploadService и т.п.), которые инжектят токен STORAGE_PROVIDER.
 * Контроллер работает с сервисом — провайдер остаётся детали реализации.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..', '..');

async function walkControllers(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      files.push(...(await walkControllers(full)));
    } else if (entry.name.endsWith('.controller.ts')) {
      files.push(full);
    }
  }
  return files;
}

const IMPORT_PATTERN = /(?:import|export)[^;]*?from\s+'(\.{1,2}\/[^']+)'/g;

describe('граница хранилища', () => {
  it('контроллеры не импортируют src/common/storage (только сервисы через DI)', async () => {
    const violations: string[] = [];
    for (const module of ['src/modules', 'src/health']) {
      const base = path.join(ROOT, ...module.split('/'));
      for (const file of await walkControllers(base)) {
        const source = await readFile(file, 'utf8');
        for (const match of source.matchAll(IMPORT_PATTERN)) {
          const resolved = path.relative(ROOT, path.resolve(path.dirname(file), match[1]!)).replace(/\\/g, '/');
          if (resolved.startsWith('src/common/storage')) {
            violations.push(`${path.relative(ROOT, file)} → ${match[1]}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });
});