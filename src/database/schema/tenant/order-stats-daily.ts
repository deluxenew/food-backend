import { pgTable, date, integer, bigint, jsonb, timestamp, primaryKey, uuid } from 'drizzle-orm/pg-core';

/** Ночная идемпотентная агрегация (upsert по PK) — см. AggregationService. */
export const orderStatsDaily = pgTable(
  'order_stats_daily',
  {
    tenantId: uuid('tenant_id').notNull(),
    date: date('date').notNull(),
    orderCount: integer('order_count').notNull().default(0),
    revenueKopecks: bigint('revenue_kopecks', { mode: 'number' }).notNull().default(0),
    avgCheckKopecks: bigint('avg_check_kopecks', { mode: 'number' }).notNull().default(0),
    cancelledCount: integer('cancelled_count').notNull().default(0),
    avgCookingMinutes: integer('avg_cooking_minutes').notNull().default(0),
    topProducts: jsonb('top_products').notNull().default([]),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.date] })],
);