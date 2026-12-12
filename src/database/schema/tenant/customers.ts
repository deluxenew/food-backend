import { pgTable, uuid, varchar, jsonb, integer, bigint, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

export const customers = pgTable(
  'customers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    name: varchar('name', { length: 200 }).notNull(),
    phone: varchar('phone', { length: 32 }).notNull(),
    email: varchar('email', { length: 200 }),
    addresses: jsonb('addresses').notNull().default([]),
    lastOrderAt: timestamp('last_order_at', { withTimezone: true }),
    ordersCount: integer('orders_count').notNull().default(0),
    totalSpentKopecks: bigint('total_spent_kopecks', { mode: 'number' }).notNull().default(0),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('customers_tenant_phone_idx').on(table.tenantId, table.phone)],
);