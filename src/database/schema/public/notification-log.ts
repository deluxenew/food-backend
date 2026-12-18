import { uuid, varchar, text, timestamp, index } from 'drizzle-orm/pg-core';
import { publicSchema } from './tenants';
import { tenants } from './tenants';

export const notificationStatusEnum = publicSchema.enum('notification_status', [
  'QUEUED',
  'SENT',
  'DELIVERED',
  'FAILED',
]);

export const notificationLog = publicSchema.table(
  'notification_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    customerId: uuid('customer_id'),
    userId: uuid('user_id'),
    templateSlug: varchar('template_slug', { length: 100 }).notNull(),
    channel: varchar('channel', { length: 20 }).notNull(),
    status: notificationStatusEnum('status').notNull().default('QUEUED'),
    providerMessageId: varchar('provider_message_id', { length: 200 }),
    // R1.2a: id события outbox — идемпотентность telegram-процессора.
    eventId: varchar('event_id', { length: 64 }),
    error: text('error'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('notification_log_tenant_created_idx').on(table.tenantId, table.createdAt)],
);