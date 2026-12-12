import { uuid, varchar, integer, timestamp } from 'drizzle-orm/pg-core';
import { publicSchema } from './tenants';
import { adCampaigns } from './ad-campaigns';

export const adCreatives = publicSchema.table('ad_creatives', {
  id: uuid('id').primaryKey().defaultRandom(),
  campaignId: uuid('campaign_id')
    .notNull()
    .references(() => adCampaigns.id, { onDelete: 'cascade' }),
  title: varchar('title', { length: 200 }).notNull(),
  description: varchar('description', { length: 500 }),
  imageUrl: varchar('image_url', { length: 500 }),
  ctaText: varchar('cta_text', { length: 100 }),
  ctaUrl: varchar('cta_url', { length: 500 }),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});