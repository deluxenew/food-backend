import {
  boolean,
  integer,
  pgTable,
  uuid,
  varchar,
  timestamp,
} from 'drizzle-orm/pg-core';

/** Стол точки с QR-токеном для заказа (tenant-схема). */
export const restaurantTables = pgTable('tables', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  label: varchar('label', { length: 40 }).notNull(),
  qrToken: varchar('qr_token', { length: 64 }).notNull(),
  seats: integer('seats'),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
