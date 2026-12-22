import { pgTable, pgEnum, uuid, varchar, bigint, timestamp, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const paymentMethodEnum = pgEnum('payment_method', ['CASH', 'CARD', 'ONLINE']);
export const paymentStatusEnum = pgEnum('payment_status', ['PENDING', 'PAID', 'FAILED', 'REFUNDED']);

export const payments = pgTable(
  'payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    // NULL для subscription-платежей.
    orderId: uuid('order_id'),
    invoiceId: uuid('invoice_id'),
    method: paymentMethodEnum('method').notNull(),
    status: paymentStatusEnum('status').notNull().default('PENDING'),
    amountKopecks: bigint('amount_kopecks', { mode: 'number' }).notNull(),
    provider: varchar('provider', { length: 50 }).notNull().default('mock'),
    providerPaymentId: varchar('provider_payment_id', { length: 120 }),
    idempotencyKey: varchar('idempotency_key', { length: 128 }),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('payments_tenant_created_idx').on(table.tenantId, table.createdAt),
    // S2: unique idempotency_key в тенанте (миграция 010) — защита от race.
    uniqueIndex('payments_tenant_idempotency_idx')
      .on(table.tenantId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),
  ],
);