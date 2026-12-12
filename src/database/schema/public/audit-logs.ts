import { uuid, varchar, jsonb, timestamp, index } from 'drizzle-orm/pg-core';
import { publicSchema } from './tenants';
import { tenants } from './tenants';

export const auditLogs = publicSchema.table(
  'audit_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'set null' }),
    userId: uuid('user_id'),
    action: varchar('action', { length: 200 }).notNull(),
    entityType: varchar('entity_type', { length: 100 }).notNull(),
    entityId: varchar('entity_id', { length: 64 }),
    // before/after diff мутации.
    changes: jsonb('changes').notNull().default({}),
    requestId: varchar('request_id', { length: 64 }),
    ip: varchar('ip', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('audit_logs_tenant_created_idx').on(table.tenantId, table.createdAt)],
);