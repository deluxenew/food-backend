import { pgTable, pgEnum, uuid, varchar, integer, timestamp } from 'drizzle-orm/pg-core';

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
  // Ручная коррекция рейтинга владельцем (сотые: 480 = 4.80). null — авто по оценкам.
  ratingOverrideHundredths: integer('rating_override_hundredths'),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});