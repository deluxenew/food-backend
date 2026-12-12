import { bigint, uuid, varchar, timestamp } from 'drizzle-orm/pg-core';
import { publicSchema } from './tenants';
import { tenants } from './tenants';
import { subscriptions } from './subscriptions';

export const invoiceStatusEnum = publicSchema.enum('invoice_status', ['PENDING', 'PAID', 'VOID']);

export const invoices = publicSchema.table('invoices', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  subscriptionId: uuid('subscription_id').references(() => subscriptions.id, { onDelete: 'set null' }),
  amountKopecks: bigint('amount_kopecks', { mode: 'number' }).notNull(),
  status: invoiceStatusEnum('status').notNull().default('PENDING'),
  provider: varchar('provider', { length: 50 }).notNull().default('mock'),
  providerInvoiceId: varchar('provider_invoice_id', { length: 120 }),
  paidAt: timestamp('paid_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});