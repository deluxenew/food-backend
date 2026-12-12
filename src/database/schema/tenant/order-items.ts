import { pgTable, uuid, varchar, jsonb, integer, bigint, timestamp } from 'drizzle-orm/pg-core';

/**
 * Цены снапшотятся на момент заказа: последующее изменение меню
 * не меняет сумму уже оформленного заказа.
 */
export const orderItems = pgTable('order_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull(),
  productId: uuid('product_id'),
  productNameSnapshot: varchar('product_name_snapshot', { length: 200 }).notNull(),
  quantity: integer('quantity').notNull(),
  unitPriceKopecksSnapshot: bigint('unit_price_kopecks_snapshot', { mode: 'number' }).notNull(),
  // [{modifierId, optionId, name, priceDeltaKopecks}]
  modifiers: jsonb('modifiers').notNull().default([]),
  totalPriceKopecks: bigint('total_price_kopecks', { mode: 'number' }).notNull(),
  comment: varchar('comment', { length: 300 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});