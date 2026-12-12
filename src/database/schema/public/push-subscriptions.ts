import { uuid, varchar, timestamp } from 'drizzle-orm/pg-core';
import { publicSchema } from './tenants';
import { tenants } from './tenants';

/** Подписки Web Push (VAPID). Мёртвые (410/404) удаляются каналом web-push. */
export const pushSubscriptions = publicSchema.table('push_subscriptions', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  customerId: uuid('customer_id'),
  userId: uuid('user_id'),
  endpoint: varchar('endpoint', { length: 1000 }).notNull().unique(),
  p256dh: varchar('p256dh', { length: 500 }).notNull(),
  auth: varchar('auth', { length: 500 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
});