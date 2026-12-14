import { eq } from 'drizzle-orm';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { withTenantTx, type TenantTx } from '../../database/with-tenant-tx';
import { tenantSettings } from '../../database/schema/tenant/tenant-settings';
import { stations } from '../../database/schema/tenant/stations';
import { categories } from '../../database/schema/tenant/categories';
import { orderNumberSeq } from '../../database/schema/tenant/order-number-seq';
import { writeOutboxEvent } from '../outbox/outbox.service';

const DEFAULT_COLORS = { primary: '#c2703d', secondary: '#f5e6d3', accent: '#e8b23a' };
/**
 * Часы работы НОВОГО тенанта (провижининг) — МАССИВ окон [{day, open, close}]
 * (контракт api-contract.md). Дефолт 10:00–23:00 ежедневно: новый тенант
 * сразу получает работающее расписание (проверка часов включена). Демо-тенанты
 * в сиде пишут пустой массив [] (круглосуточно) — см. src/database/seed.ts.
 */
const DEFAULT_WORKING_HOURS: Array<{ day: string; open: string; close: string }> = [
  { day: 'mon', open: '10:00', close: '23:00' },
  { day: 'tue', open: '10:00', close: '23:00' },
  { day: 'wed', open: '10:00', close: '23:00' },
  { day: 'thu', open: '10:00', close: '23:00' },
  { day: 'fri', open: '10:00', close: '23:00' },
  { day: 'sat', open: '10:00', close: '23:00' },
  { day: 'sun', open: '10:00', close: '23:00' },
];

/**
 * Дефолты тенантовой схемы (идемпотентно): настройки, станции
 * GRILL/ASSEMBLY/PACKING, категории-заглушки, seq номеров заказов.
 * Выполняется внутри withTenantTx (search_path = schema тенанта).
 */
export async function seedTenantDefaults(tx: TenantTx, tenantId: string): Promise<void> {
  await tx
    .insert(tenantSettings)
    .values({ tenantId, colors: DEFAULT_COLORS, workingHours: DEFAULT_WORKING_HOURS, acceptsOrders: true })
    .onConflictDoNothing();

  const existingStations = await tx.select({ id: stations.id }).from(stations).where(eq(stations.tenantId, tenantId)).limit(1);
  if (existingStations.length === 0) {
    await tx.insert(stations).values([
      { tenantId, name: 'Гриль', type: 'GRILL', capacity: 2, stepOrder: 1 },
      { tenantId, name: 'Сборка', type: 'ASSEMBLY', capacity: 3, stepOrder: 2 },
      { tenantId, name: 'Упаковка', type: 'PACKING', capacity: 4, stepOrder: 3 },
    ]);
  }

  const existingCategories = await tx.select({ id: categories.id }).from(categories).limit(1);
  if (existingCategories.length === 0) {
    await tx.insert(categories).values([
      { tenantId, name: 'Шаурма', slug: 'shawarma', sortOrder: 1 },
      { tenantId, name: 'Напитки', slug: 'drinks', sortOrder: 2 },
      { tenantId, name: 'Соусы', slug: 'sauces', sortOrder: 3 },
      { tenantId, name: 'Комбо', slug: 'combo', sortOrder: 4 },
    ]);
  }

  await tx.insert(orderNumberSeq).values({ tenantId, lastNumber: 0 }).onConflictDoNothing();
}

/** Полный цикл: дефолты + outbox tenant.created (в одной транзакции). */
export async function finalizeProvisioning(tenantId: string, tenantName: string): Promise<void> {
  await withTenantTx(tenantId, async (tx) => {
    await seedTenantDefaults(tx, tenantId);
    await writeOutboxEvent(tx, {
      eventType: 'tenant.created',
      aggregateType: 'tenant',
      aggregateId: tenantId,
      tenantId,
      payload: { v: 1, tenantId, name: tenantName },
    });
  });
}

export { DEFAULT_COLORS, DEFAULT_WORKING_HOURS };

/** Валидация слага нового тенанта → schema_name. */
export function schemaNameForSlug(slug: string): string {
  const schemaName = `tenant_${slug.replace(/-/g, '_')}`;
  if (!/^tenant_[a-z0-9_]{1,48}$/.test(schemaName)) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, `Невалидный slug тенанта: ${slug}`);
  }
  return schemaName;
}