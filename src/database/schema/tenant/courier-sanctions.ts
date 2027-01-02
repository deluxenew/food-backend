import { pgTable, uuid, varchar, text, timestamp, index } from 'drizzle-orm/pg-core';
import { couriers } from './couriers';

/**
 * K1: журнал санкций курьеров (блокировки владельцем, в K5+ — авто-блокировки
 * по нормам). Запись постоянна; unblock закрывает открытые записи
 * (resolved_at/resolved_by), но не удаляет историю.
 */
export const courierSanctions = pgTable(
  'courier_sanctions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    courierId: uuid('courier_id')
      .notNull()
      .references(() => couriers.id, { onDelete: 'cascade' }),
    code: varchar('code', { length: 64 }).notNull(),
    reason: text('reason').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedBy: uuid('resolved_by'),
  },
  (table) => [index('courier_sanctions_courier_created_idx').on(table.courierId, table.createdAt)],
);
