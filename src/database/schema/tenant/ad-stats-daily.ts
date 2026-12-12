import { pgTable, date, integer, numeric, timestamp, primaryKey, uuid } from 'drizzle-orm/pg-core';

export const adStatsDaily = pgTable(
  'ad_stats_daily',
  {
    tenantId: uuid('tenant_id').notNull(),
    date: date('date').notNull(),
    campaignId: uuid('campaign_id').notNull(),
    impressions: integer('impressions').notNull().default(0),
    clicks: integer('clicks').notNull().default(0),
    // numeric(5,2): CTR в процентах.
    ctr: numeric('ctr', { precision: 5, scale: 2, mode: 'number' }).notNull().default(0),
    conversions: integer('conversions').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.date, table.campaignId] })],
);