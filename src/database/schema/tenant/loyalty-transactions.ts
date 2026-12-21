import { pgTable, uuid, varchar, bigint, timestamp } from 'drizzle-orm/pg-core';

/**
 * R2.1a: неизменяемый ledger баллов. points > 0 — начисление (EARN),
 * points < 0 — списание (REDEEM) или ручная корректировка (ADJUST).
 */
export const loyaltyTransactions = pgTable('loyalty_transactions', {
  id: uuid('id').primaryKey().defaultRandom(),
  customerId: uuid('customer_id').notNull(),
  orderId: uuid('order_id'),
  type: varchar('type', { length: 16 }).notNull(),
  points: bigint('points', { mode: 'number' }).notNull(),
  balanceAfter: bigint('balance_after', { mode: 'number' }).notNull(),
  comment: varchar('comment', { length: 200 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
