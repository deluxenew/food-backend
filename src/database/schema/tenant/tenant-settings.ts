import { pgTable, uuid, varchar, jsonb, boolean, bigint, timestamp } from 'drizzle-orm/pg-core';

/**
 * Тенантовые таблицы объявлены БЕЗ квалификации схемы: drizzle эмитит
 * неквалифицированные имена, а withTenantTx ставит search_path на
 * tenant_{slug}, public. Имя схемы подставляется только из public.tenants.
 */
export const tenantSettings = pgTable('tenant_settings', {
  tenantId: uuid('tenant_id').primaryKey(),
  logoUrl: varchar('logo_url', { length: 500 }),
  colors: jsonb('colors').notNull().default({}),
  workingHours: jsonb('working_hours').notNull().default({}),
  // GeoJSON Polygon зоны доставки.
  deliveryZone: jsonb('delivery_zone'),
  // K1: GeoJSON Polygon города/зоны работы точки (ограничение рабочей зоны курьера).
  cityArea: jsonb('city_area'),
  deliveryBaseFeeKopecks: bigint('delivery_base_fee_kopecks', { mode: 'number' }).notNull().default(0),
  deliveryPerKmKopecks: bigint('delivery_per_km_kopecks', { mode: 'number' }).notNull().default(0),
  minOrderKopecks: bigint('min_order_kopecks', { mode: 'number' }).notNull().default(0),
  currency: varchar('currency', { length: 3 }).notNull().default('RUB'),
  timezone: varchar('timezone', { length: 50 }).notNull().default('Europe/Moscow'),
  acceptsOrders: boolean('accepts_orders').notNull().default(true),
  /** R1.5a: {"cancelWindowMin": 5} — окно отмены заказа клиентом в минутах. */
  cancelSettings: jsonb('cancel_settings').notNull().default({ cancelWindowMin: 5 }),
  /** R2.1a: {"enabled":true,"earnPercent":5,"maxRedeemPercent":50} — баллы лояльности. */
  loyaltySettings: jsonb('loyalty_settings').notNull().default({ enabled: true, earnPercent: 5, maxRedeemPercent: 50 }),
  /** Фаза 5: квота хранилища (байты) — суммарный размер живых файлов тенанта. */
  maxStorageBytes: bigint('max_storage_bytes', { mode: 'number' }).notNull().default(1024 * 1024 * 1024),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});