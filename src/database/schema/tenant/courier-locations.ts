import { pgTable, uuid, doublePrecision, timestamp } from 'drizzle-orm/pg-core';

/** R1.1c: последняя живая позиция курьера по доставке (одна строка на заказ). */
export const courierLocations = pgTable('courier_locations', {
  deliveryId: uuid('delivery_id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  orderId: uuid('order_id').notNull().unique(),
  lat: doublePrecision('lat').notNull(),
  lon: doublePrecision('lon').notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
});
