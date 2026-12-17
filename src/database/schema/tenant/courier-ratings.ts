import { pgTable, uuid, varchar, integer, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

/**
 * Оценка клиентом доставленного заказа (по одной на доставку).
 * Курьер определяется через delivery_orders.courier_id.
 */
export const courierRatings = pgTable(
  'courier_ratings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    deliveryId: uuid('delivery_id').notNull(),
    stars: integer('stars').notNull(),
    customerPhone: varchar('customer_phone', { length: 32 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('courier_ratings_delivery_unique').on(table.deliveryId),
  ],
);