import { pgTable, uuid, bigint, timestamp } from 'drizzle-orm/pg-core';

/** R2.1a: баланс баллов лояльности по карточке клиента (1 балл = 1 ₽). */
export const loyaltyAccounts = pgTable('loyalty_accounts', {
  customerId: uuid('customer_id').primaryKey(),
  balancePoints: bigint('balance_points', { mode: 'number' }).notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
