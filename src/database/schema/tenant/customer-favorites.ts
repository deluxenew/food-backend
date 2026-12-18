import { pgTable, uuid, timestamp, index } from 'drizzle-orm/pg-core';
import { customers } from './customers';

/** Избранное клиента (R1.4b): один товар один раз на карточку клиента. */
export const customerFavorites = pgTable(
  'customer_favorites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.id, { onDelete: 'cascade' }),
    productId: uuid('product_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('customer_favorites_customer_idx').on(table.customerId, table.createdAt)],
);
