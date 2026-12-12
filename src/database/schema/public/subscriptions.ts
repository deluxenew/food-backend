import { bigint, uuid, timestamp } from 'drizzle-orm/pg-core';
import { publicSchema } from './tenants';
import { tenants, tenantPlanEnum } from './tenants';

export const subscriptionStatusEnum = publicSchema.enum('subscription_status', ['ACTIVE', 'PAST_DUE', 'CANCELLED']);

export const subscriptions = publicSchema.table('subscriptions', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id')
    .notNull()
    .unique()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  plan: tenantPlanEnum('plan').notNull(),
  // bigint копейки, в приложении — number (копейки < 2^53).
  amountKopecks: bigint('amount_kopecks', { mode: 'number' }).notNull(),
  status: subscriptionStatusEnum('status').notNull().default('ACTIVE'),
  currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }).notNull(),
  nextBillingAt: timestamp('next_billing_at', { withTimezone: true }).notNull(),
  graceUntil: timestamp('grace_until', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});