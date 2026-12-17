import { sql } from 'drizzle-orm';
import { pgTable, uuid, varchar, text, integer, boolean, bigint, timestamp, index, uniqueIndex } from 'drizzle-orm/pg-core';

export const products = pgTable(
  'products',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    categoryId: uuid('category_id').notNull(),
    name: varchar('name', { length: 200 }).notNull(),
    slug: varchar('slug', { length: 100 }).notNull(),
    description: text('description'),
    priceKopecks: bigint('price_kopecks', { mode: 'number' }).notNull(),
    oldPriceKopecks: bigint('old_price_kopecks', { mode: 'number' }),
    imageUrl: varchar('image_url', { length: 500 }),
    icon: varchar('icon', { length: 64 }),
    isAvailable: boolean('is_available').notNull().default(true),
    preparationTimeMin: integer('preparation_time_min').notNull().default(10),
    weightGrams: integer('weight_grams'),
    calories: integer('calories'),
    tags: text('tags').array().notNull().default([]),
    sortOrder: integer('sort_order').notNull().default(0),
    version: integer('version').notNull().default(1),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('products_tenant_slug_idx').on(table.tenantId, table.slug),
    index('products_tenant_category_idx').on(table.tenantId, table.categoryId),
    sql`CHECK (${table.priceKopecks} >= 0)`,
  ],
);