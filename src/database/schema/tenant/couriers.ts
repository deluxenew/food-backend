import { pgTable, pgEnum, uuid, varchar, timestamp } from 'drizzle-orm/pg-core';

export const courierStatusEnum = pgEnum('courier_status', ['AVAILABLE', 'DELIVERING', 'OFFLINE']);

export const couriers = pgTable('couriers', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  // Связь с public.users (роль COURIER) — опциональна.
  userId: uuid('user_id'),
  name: varchar('name', { length: 200 }).notNull(),
  phone: varchar('phone', { length: 32 }).notNull(),
  status: courierStatusEnum('status').notNull().default('AVAILABLE'),
  currentOrderId: uuid('current_order_id'),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});