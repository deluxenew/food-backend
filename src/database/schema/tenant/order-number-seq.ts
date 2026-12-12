import { pgTable, integer, uuid } from 'drizzle-orm/pg-core';

/**
 * Атомарная выдача per-tenant номера заказа:
 * UPDATE order_number_seq SET last_number = last_number + 1 RETURNING last_number.
 * ЗАПРЕЩЕНО MAX(order_number)+1 (гонки двух планшетов).
 */
export const orderNumberSeq = pgTable('order_number_seq', {
  tenantId: uuid('tenant_id').primaryKey(),
  lastNumber: integer('last_number').notNull().default(0),
});