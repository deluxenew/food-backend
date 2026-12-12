import { pgTable, uuid, varchar, boolean, bigint, integer, timestamp } from 'drizzle-orm/pg-core';

export const modifierOptions = pgTable('modifier_options', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  modifierId: uuid('modifier_id').notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  priceDeltaKopecks: bigint('price_delta_kopecks', { mode: 'number' }).notNull().default(0),
  isDefault: boolean('is_default').notNull().default(false),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});