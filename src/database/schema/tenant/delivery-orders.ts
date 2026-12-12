import { pgTable, pgEnum, uuid, jsonb, integer, bigint, timestamp } from 'drizzle-orm/pg-core';

export const deliveryStatusEnum = pgEnum('delivery_status', [
  'WAITING',
  'ASSIGNED',
  'PICKED_UP',
  'DELIVERING',
  'DELIVERED',
  'CANCELLED',
]);

export const deliveryOrders = pgTable('delivery_orders', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  orderId: uuid('order_id').notNull().unique(),
  courierId: uuid('courier_id'),
  status: deliveryStatusEnum('status').notNull().default('WAITING'),
  pickupAddress: jsonb('pickup_address').notNull().default({}),
  deliveryAddress: jsonb('delivery_address').notNull().default({}),
  distanceMeters: integer('distance_meters'),
  estimatedMinutes: integer('estimated_minutes'),
  actualMinutes: integer('actual_minutes'),
  feeKopecks: bigint('fee_kopecks', { mode: 'number' }).notNull().default(0),
  assignedAt: timestamp('assigned_at', { withTimezone: true }),
  pickedUpAt: timestamp('picked_up_at', { withTimezone: true }),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});