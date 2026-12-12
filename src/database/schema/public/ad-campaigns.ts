import { uuid, varchar, jsonb, boolean, integer, timestamp } from 'drizzle-orm/pg-core';
import { publicSchema } from './tenants';
import { tenants } from './tenants';

export const adTypeEnum = publicSchema.enum('ad_type', ['BANNER', 'POPUP', 'PUSH']);
export const adPlacementEnum = publicSchema.enum('ad_placement', ['MENU_BOTTOM', 'CART', 'ORDER_STATUS', 'PROMO_PAGE']);

/** tenant_id NULL = глобальная кампания платформы (показывается всем тенантам). */
export const adCampaigns = publicSchema.table('ad_campaigns', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 200 }).notNull(),
  type: adTypeEnum('type').notNull(),
  placement: adPlacementEnum('placement').notNull(),
  // targeting: временные диапазоны, order_type и т.п.
  targeting: jsonb('targeting').notNull().default({}),
  startsAt: timestamp('starts_at', { withTimezone: true }),
  endsAt: timestamp('ends_at', { withTimezone: true }),
  isActive: boolean('is_active').notNull().default(true),
  priority: integer('priority').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});