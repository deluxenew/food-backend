import { uuid, varchar, inet, timestamp, index } from 'drizzle-orm/pg-core';
import { publicSchema } from './tenants';
import { tenants } from './tenants';
import { adCampaigns } from './ad-campaigns';
import { adCreatives } from './ad-creatives';

export const adImpressions = publicSchema.table(
  'ad_impressions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    creativeId: uuid('creative_id')
      .notNull()
      .references(() => adCreatives.id, { onDelete: 'cascade' }),
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => adCampaigns.id, { onDelete: 'cascade' }),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    sessionId: varchar('session_id', { length: 120 }).notNull(),
    customerId: uuid('customer_id'),
    userAgent: varchar('user_agent', { length: 300 }),
    ip: inet('ip'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('ad_impressions_campaign_created_idx').on(table.campaignId, table.createdAt),
    index('ad_impressions_tenant_created_idx').on(table.tenantId, table.createdAt),
  ],
);