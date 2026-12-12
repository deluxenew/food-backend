import { pgTable, uuid, integer, timestamp, index } from 'drizzle-orm/pg-core';

export const queueItems = pgTable(
  'queue_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    orderId: uuid('order_id').notNull().unique(),
    stationId: uuid('station_id'),
    priority: integer('priority').notNull().default(3),
    position: integer('position').notNull(),
    estimatedMinutes: integer('estimated_minutes').notNull().default(0),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('queue_items_tenant_position_idx').on(table.tenantId, table.position)],
);