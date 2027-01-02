import { bigserial, bigint, uuid, varchar, jsonb, timestamp, index, integer, text } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { publicSchema } from './tenants';

/**
 * Transactional outbox: событие пишется В ТОЙ ЖЕ транзакции, что и изменение.
 * sequence — глобальный монотонный номер (bigserial) для sync:resume.
 */
export const outboxEvents = publicSchema.table(
  'outbox_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    tenantId: uuid('tenant_id'),
    eventType: varchar('event_type', { length: 100 }).notNull(),
    aggregateType: varchar('aggregate_type', { length: 50 }).notNull(),
    aggregateId: varchar('aggregate_id', { length: 64 }).notNull(),
    payload: jsonb('payload').notNull(),
    // Глобальный монотонный номер из отдельной последовательности (sync:resume).
    sequence: bigint('sequence', { mode: 'number' })
      .notNull()
      .default(sql`nextval('outbox_sequence_seq')`),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
    /** T08: число попыток обработки (учёт ретраев диспетчера). */
    attempts: integer('attempts').notNull().default(0),
    /** T08: последняя ошибка обработчика (для разбора dead-событий). */
    lastError: text('last_error'),
    /** T08: 'pending' — в очереди, 'dead' — исчерпаны попытки (пропускается). */
    status: varchar('status', { length: 20 }).notNull().default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Частичный индекс: undispatched-хвост очереди.
    index('outbox_events_undispatched_idx')
      .on(table.sequence)
      .where(sql`(${table.dispatchedAt} IS NULL)`),
  ],
);