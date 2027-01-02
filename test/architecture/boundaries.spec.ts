/**
 * Архитектурные границы (статический анализ импортов).
 *
 * Правило 1: слои common/config/database НЕ могут импортировать src/modules/**.
 * Правило 2: кросс-модульные импорты внутри src/modules/** — только из
 *   разрешённого списка (shared-инфраструктура: outbox, чистая машина состояний,
 *   DTO-типы auth, realtime-гейтвеи диспетчера).
 * Правило 3: запрещённые зависимости (bcrypt/argon2/sharp/Prisma/TypeORM/mongoose)
 *   отсутствуют в package.json.
 * Правило 4: файлы src/database/schema/** — ЧИСТЫЕ объявления таблиц; они не
 *   могут импортировать соединения (connection/redis/with-tenant-tx). Схема
 *   не тянет пул: объявления переиспользуются в сервисх без побочных эффектов.
 * Правило 5: файл, импортирующий таблицы src/database/schema/tenant/**, НЕ может
 *   импортировать соединение (db/pool) из src/database/connection — тенантовые
 *   таблицы доступны только через withTenantTx (search_path = схема тенанта).
 *   Type-импорты считаются. Исключения: with-tenant-tx/seed/migrate и scripts/**.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..', '..');

async function walkTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      files.push(...(await walkTsFiles(full)));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
      files.push(full);
    }
  }
  return files;
}

const IMPORT_PATTERN = /(?:import|export)[^;]*?from\s+'(\.{1,2}\/[^']+)'/g;

/**
 * Исключения правила 1: seed — скрипт bootstrap, намеренно переиспользующий
 * доменные сервисы (AnalyticsService.aggregateDay для демо-агрегатов).
 */
const RULE1_ALLOWLIST = new Set(['src/database/seed.ts']);

/**
 * Исключения правила 4: schema-файлы, которым разрешено тянуть соединение.
 * Пустой — исключений нет; потенциальные добавляются только с обоснованием.
 */
const RULE4_ALLOWLIST = new Set<string>();

/**
 * Исключения правила 5: файлы, легитимно совмещающие тенант-схему и соединение.
 * with-tenant-tx — сам шлюз тенантовых транзакций; seed/migrate — bootstrap-скрипты
 * БД (провижининг/миграции всех схем). scripts/** — CLI-скрипты вне области обхода.
 * Потенциальные добавления — только с обоснованием.
 */
const RULE5_ALLOWLIST = new Set(['src/database/with-tenant-tx.ts', 'src/database/seed.ts', 'src/database/migrate.ts']);

/** Модули соединения, запрещённые для schema/** (имя без расширения). */
const FORBIDDEN_CONNECTION_MODULES = new Set(['connection', 'redis', 'with-tenant-tx', 'tenant-lock']);

function extractRelativeImports(source: string): string[] {
  const result: string[] = [];
  for (const match of source.matchAll(IMPORT_PATTERN)) {
    result.push(match[1]!);
  }
  return result;
}

/** Разрешённые кросс-модульные импорты (относительные пути из каталога модуля). */
const ALLOWED_CROSS_MODULE_IMPORTS = new Set([
  '../outbox/outbox.service', // writeOutboxEvent — общая pure-функция
  '../realtime/client.gateway', // диспетчер outbox → клиентские события
  '../realtime/staff.gateway', // диспетчер outbox → события кухни/персонала
  '../realtime/platform.gateway', // диспетчер outbox → платформенные события
  '../realtime/client-event-projector', // диспетчер outbox → проекции для /client
  '../realtime/order-access.service', // delivery → proof владения заказом для геопозиции (R1.1c)
  '../realtime/realtime.module', // OutboxModule → RealtimeModule (gateway-зависимость)
  '../orders/order-state-machine', // чистая машина состояний (delivery)
  '../tenants/tenants.service', // auth → тенанты (регистрация/провижининг)
  '../tenants/tenants.module', // auth → TenantsModule
  '../auth/dto/auth.dto', // type-only импорт DTO регистрации
  '../notifications/telegram.service', // диспетчер outbox → telegram-процессор (R1.2a)
  '../notifications/notifications.module', // OutboxModule → NotificationsModule (TelegramService)
  '../auth/auth.module', // StaffModule → AuthModule (PasswordService/TokensService)
  '../auth/password.service', // staff/delivery → пароль (accept-инвайт, регистрация курьера K1)
  '../auth/tokens.service', // staff → отзыв refresh-семей; delivery K1 → выдача пары курьеру
  '../auth/users.repository', // delivery K1 → создание public.users курьера (COURIER)
  '../auth/staff-invite-code', // staff → чистый хелпер кода инвайта
  '../loyalty/loyalty-processor', // диспетчер outbox → начисление баллов за COMPLETED (R2.1a)
  '../client-data/own-customer', // loyalty → резолв своей карточки клиента (дедупликация R1.4b)
  '../files/files.module', // menu → FilesModule (DI FilesService: uploads фото меню)
  '../files/files.service', // menu → FilesService (upload/resolveUrlInTx для imageId)
  '../promotions/promo-pricing', // orders → чистый расчёт промо-скидки в createOrder (T01)
]);

describe('архитектурные границы', () => {
  it('common/config/database не импортируют src/modules', async () => {
    const violations: string[] = [];
    for (const layer of ['src/common', 'src/config', 'src/database']) {
      const files = await walkTsFiles(path.join(ROOT, layer));
      for (const file of files) {
        const rel = path.relative(ROOT, file).replace(/\\/g, '/');
        if (RULE1_ALLOWLIST.has(rel)) continue; // seed — осознанное исключение (см. выше).
        const source = await readFile(file, 'utf8');
        for (const imp of extractRelativeImports(source)) {
          const resolved = path.relative(ROOT, path.resolve(path.dirname(file), imp));
          if (resolved.startsWith(path.join('src', 'modules'))) {
            violations.push(`${rel} → ${imp}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('кросс-модульные импорты только из разрешённого списка', async () => {
    const violations: string[] = [];
    const modulesDir = path.join(ROOT, 'src', 'modules');
    const moduleDirs = await readdir(modulesDir, { withFileTypes: true });
    for (const entry of moduleDirs) {
      if (!entry.isDirectory()) continue;
      const moduleDir = path.join(modulesDir, entry.name);
      const files = await walkTsFiles(moduleDir);
      for (const file of files) {
        const source = await readFile(file, 'utf8');
        for (const imp of extractRelativeImports(source)) {
          // Кросс-модульный = ../<другой-модуль>/...
          const crossMatch = /^\.\.\/([a-z0-9-]+)\//.exec(imp);
          if (!crossMatch) continue;
          if (crossMatch[1] === entry.name) continue; // внутри своего модуля
          if (!ALLOWED_CROSS_MODULE_IMPORTS.has(imp)) {
            violations.push(`${path.relative(ROOT, file)} → ${imp}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('schema/** не импортирует соединения (connection/redis/with-tenant-tx/tenant-lock)', async () => {
    const violations: string[] = [];
    const schemaDir = path.join(ROOT, 'src', 'database', 'schema');
    const files = await walkTsFiles(schemaDir);
    for (const file of files) {
      const rel = path.relative(ROOT, file).replace(/\\/g, '/');
      if (RULE4_ALLOWLIST.has(rel)) continue;
      const source = await readFile(file, 'utf8');
      for (const imp of extractRelativeImports(source)) {
        const target = path.resolve(path.dirname(file), imp).replace(/\\/g, '/');
        const base = target.slice(target.lastIndexOf('/') + 1);
        if (FORBIDDEN_CONNECTION_MODULES.has(base)) {
          violations.push(`${rel} → ${imp}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('файл с импортами schema/tenant/** не тянет соединение (db/pool)', async () => {
    const violations: string[] = [];
    for (const layer of ['src/modules', 'src/common', 'src/database']) {
      const files = await walkTsFiles(path.join(ROOT, layer));
      for (const file of files) {
        const rel = path.relative(ROOT, file).replace(/\\/g, '/');
        if (RULE5_ALLOWLIST.has(rel) || rel.startsWith('scripts/')) continue;
        const source = await readFile(file, 'utf8');
        let hasTenantSchema = false;
        let hasConnection = false;
        for (const imp of extractRelativeImports(source)) {
          // Type-импорты считаются: IMPORT_PATTERN ловит и import type/export от.
          const resolved = path.relative(ROOT, path.resolve(path.dirname(file), imp)).replace(/\\/g, '/');
          if (resolved.startsWith('src/database/schema/tenant')) hasTenantSchema = true;
          if (resolved === 'src/database/connection') hasConnection = true;
        }
        if (hasTenantSchema && hasConnection) violations.push(rel);
      }
    }
    expect(violations).toEqual([]);
  });

  it('запрещённые зависимости отсутствуют в package.json', async () => {
    const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const forbidden = ['bcrypt', 'argon2', 'sharp', 'prisma', 'typeorm', 'mongoose', '@nestjs/bullmq', '@prisma/client'];
    const all = { ...pkg.dependencies, ...pkg.devDependencies };
    const present = forbidden.filter((name) => name in all);
    expect(present).toEqual([]);
  });
});