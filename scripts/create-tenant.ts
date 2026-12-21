/* eslint-disable no-console -- CLI-скрипт: консольный вывод это интерфейс. */
/**
 * Скрипт создания тенанта напрямую через БД (для dev/test без API).
 *
 * Usage: npm run tenant:create -- --slug my-shop --name "Мой магазин" [--plan FREE|BASIC|BUSINESS|PREMIUM]
 *
 * Создаёт: public.tenants + схема tenant_{slug} (tenant-миграции) + подписку +
 * дефолты тенантовой схемы + outbox-событие tenant.created.
 * Для продакшена использовать платформенный API (POST /api/v1/tenants).
 */
import { eq } from 'drizzle-orm';
import { db, pool, closeDatabase } from '../src/database/connection';
import { provisionTenantSchema } from '../src/database/tenant-schema.service';
import { tenants } from '../src/database/schema/public/tenants';
import { subscriptions } from '../src/database/schema/public/subscriptions';
import { platformSettings } from '../src/database/schema/public/platform-settings';
import { finalizeProvisioning } from '../src/modules/tenants/tenant-defaults.service';
import { DEFAULT_PLAN_PRICES, parsePlanPrices } from '../src/modules/tenants/platform-settings-prices';

/**
 * Цены тарифов из настройки billing.plans (B-SA3); при отсутствии таблицы/
 * строки — встроенный fallback DEFAULT_PLAN_PRICES (зеркалит сид миграции 006).
 */
async function planPrices(): Promise<Record<string, number>> {
  try {
    const [row] = await db
      .select({ value: platformSettings.value })
      .from(platformSettings)
      .where(eq(platformSettings.key, 'billing.plans'));
    return parsePlanPrices(row?.value) ?? DEFAULT_PLAN_PRICES;
  } catch {
    return DEFAULT_PLAN_PRICES;
  }
}

function parseArgs(argv: string[]): { slug?: string; name?: string; plan: string } {
  const result: { slug?: string; name?: string; plan: string } = { plan: 'FREE' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--slug') result.slug = argv[++i];
    else if (arg === '--name') result.name = argv[++i];
    else if (arg === '--plan') result.plan = argv[++i] ?? result.plan;
  }
  return result;
}

async function main(): Promise<void> {
  const { slug, name, plan } = parseArgs(process.argv.slice(2));
  if (!slug || !name) {
    console.error('Usage: npm run tenant:create -- --slug my-shop --name "Мой магазин" [--plan FREE]');
    process.exit(1);
  }
  if (!['FREE', 'BASIC', 'BUSINESS', 'PREMIUM'].includes(plan)) {
    console.error(`Невалидный план: ${plan}`);
    process.exit(1);
  }

  const schemaName = `tenant_${slug.replace(/-/g, '_')}`;
  if (!/^tenant_[a-z0-9_]{1,48}$/.test(schemaName)) {
    console.error(`Slug "${slug}" не подходит: схема должна соответствовать ^tenant_[a-z0-9_]{1,48}$`);
    process.exit(1);
  }

  const existing = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, slug)).limit(1);
  if (existing.length > 0) {
    console.error(`Тенант "${slug}" уже существует`);
    process.exit(1);
  }

  // 1. Схема + tenant-миграции (одна транзакция соединения).
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await provisionTenantSchema(client, schemaName);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  // 2. Тенант + подписка (цена тарифа — из настройки billing.plans).
  const prices = await planPrices();
  const [tenant] = await db
    .insert(tenants)
    .values({ slug, schemaName, name, plan: plan as 'FREE' | 'BASIC' | 'BUSINESS' | 'PREMIUM', status: 'ACTIVE' })
    .returning({ id: tenants.id });
  await db.insert(subscriptions).values({
    tenantId: tenant!.id,
    plan: plan as 'FREE' | 'BASIC' | 'BUSINESS' | 'PREMIUM',
    amountKopecks: prices[plan] ?? 0,
    status: 'ACTIVE',
    currentPeriodEnd: new Date(Date.now() + 30 * 24 * 3_600_000),
    nextBillingAt: new Date(Date.now() + 30 * 24 * 3_600_000),
  });

  // 3. Дефолты схемы + outbox tenant.created.
  await finalizeProvisioning(tenant!.id, name);

  console.log(`Тенант создан: ${slug} (${plan}), schema=${schemaName}, id=${tenant!.id}`);
  await closeDatabase();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});