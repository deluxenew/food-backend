import {
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  uuid,
  varchar,
  timestamp,
} from 'drizzle-orm/pg-core';

/** Отзыв клиента о заказе/точке (tenant-схема). */
export const orderReviews = pgTable('order_reviews', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  orderId: uuid('order_id').notNull(),
  customerId: uuid('customer_id'),
  customerName: varchar('customer_name', { length: 120 }),
  rating: smallint('rating').notNull(),
  text: text('text'),
  photos: jsonb('photos').$type<string[]>().notNull().default([]),
  reply: text('reply'),
  status: varchar('status', { length: 20 }).notNull().default('PUBLISHED'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
