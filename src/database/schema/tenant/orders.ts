import { pgTable,
  pgEnum,
  uuid,
  varchar,
  text,
  integer,
  bigint,
  jsonb,
  timestamp,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { restaurantTables } from './tables';

export const orderStatusEnum = pgEnum('order_status', [
  'CREATED',
  'CONFIRMED',
  'COOKING',
  'READY',
  'DELIVERING',
  'COMPLETED',
  'CANCELLED',
]);
export const orderTypeEnum = pgEnum('order_type', ['DINE_IN', 'TAKEAWAY', 'DELIVERY']);

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    orderNumber: integer('order_number').notNull(),
    customerId: uuid('customer_id'),
    status: orderStatusEnum('status').notNull().default('CREATED'),
    orderType: orderTypeEnum('order_type').notNull(),
    subtotalKopecks: bigint('subtotal_kopecks', { mode: 'number' }).notNull(),
    discountKopecks: bigint('discount_kopecks', { mode: 'number' }).notNull().default(0),
    deliveryFeeKopecks: bigint('delivery_fee_kopecks', { mode: 'number' }).notNull().default(0),
    totalKopecks: bigint('total_kopecks', { mode: 'number' }).notNull(),
    comment: text('comment'),
    scheduledAt: timestamp('scheduled_at', { withTimezone: true }),
  // T06: FK на стол (миграция 018); удаление стола → table_id NULL.
  tableId: uuid('table_id').references(() => restaurantTables.id, { onDelete: 'set null' }),
  tableLabel: varchar('table_label', { length: 40 }),
  deliveryAddress: jsonb('delivery_address'),
    // Гостевой трекинг заказа: sha256-хеш токена из ответа создания (plaintext не храним).
    customerAccessTokenHash: varchar('customer_access_token_hash', { length: 64 }),
    // Оптимистичная блокировка.
    version: integer('version').notNull().default(1),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    cookingAt: timestamp('cooking_at', { withTimezone: true }),
    readyAt: timestamp('ready_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelReason: text('cancel_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('orders_tenant_number_idx').on(table.tenantId, table.orderNumber),
    index('orders_tenant_status_created_idx').on(table.tenantId, table.status, table.createdAt),
    index('orders_access_token_hash_idx').on(table.customerAccessTokenHash),
  ],
);