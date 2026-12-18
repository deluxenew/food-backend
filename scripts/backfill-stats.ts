/**
 * Разовая простановка демо-агрегатов статистики для уже существующих тенантов.
 * Идемпотентна (upsert по PK tenant+date), можно запускать повторно.
 *
 * Использование: npx tsx scripts/backfill-stats.ts [days]
 */
import { db, closeDatabase } from '../src/database/connection';
import { tenants } from '../src/database/schema/public/tenants';
import { seedStatsForTenant } from '../src/database/seed';

async function main(): Promise<void> {
  const days = Number(process.argv[2] ?? '14');
  const rows = await db.select({ id: tenants.id, slug: tenants.slug }).from(tenants);
  for (const row of rows) {
    await seedStatsForTenant(row.id, days);
    // eslint-disable-next-line no-console -- CLI-скрипт, вывод оператору.
    console.log(`stats backfilled: ${row.slug} (${days} дней)`);
  }
  await closeDatabase();
}

main().catch((error) => {
  // eslint-disable-next-line no-console -- CLI-скрипт, вывод оператору.
  console.error(error);
  process.exit(1);
});