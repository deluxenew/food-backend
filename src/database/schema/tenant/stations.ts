import { pgTable, pgEnum, uuid, varchar, boolean, integer, timestamp } from 'drizzle-orm/pg-core';

export const stationTypeEnum = pgEnum('station_type', ['GRILL', 'ASSEMBLY', 'PACKING', 'CUSTOM']);

export const stations = pgTable('stations', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  type: stationTypeEnum('type').notNull(),
  capacity: integer('capacity').notNull().default(3),
  isActive: boolean('is_active').notNull().default(true),
  // Порядок станции в производственном цикле (GRILL=1, ASSEMBLY=2, PACKING=3).
  stepOrder: integer('step_order').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});