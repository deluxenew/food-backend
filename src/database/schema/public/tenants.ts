import { pgEnum, pgTable, uuid, varchar, jsonb, timestamp } from 'drizzle-orm/pg-core';

/**
 * Drizzle запрещает pgSchema('public') (public — дефолтная схема). Все
 * public-таблицы объявлены через этот shim: table/enum — это просто
 * pgTable/pgEnum ( неквалифицированные имена → search_path включает public).
 */
export const publicSchema = { table: pgTable, enum: pgEnum } as const;

export const tenantPlanEnum = publicSchema.enum('tenant_plan', ['FREE', 'BASIC', 'BUSINESS', 'PREMIUM']);
export const tenantStatusEnum = publicSchema.enum('tenant_status', ['ACTIVE', 'SUSPENDED', 'CANCELLED']);

export const tenants = publicSchema.table('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: varchar('slug', { length: 64 }).notNull().unique(),
  schemaName: varchar('schema_name', { length: 64 }).notNull().unique(),
  name: varchar('name', { length: 200 }).notNull(),
  legalName: varchar('legal_name', { length: 200 }),
  /** Адрес точки для публичного каталога (поиск по адресу); может быть NULL. */
  address: varchar('address', { length: 300 }),
  phone: varchar('phone', { length: 32 }),
  email: varchar('email', { length: 200 }),
  plan: tenantPlanEnum('plan').notNull().default('FREE'),
  status: tenantStatusEnum('status').notNull().default('ACTIVE'),
  settings: jsonb('settings').notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});