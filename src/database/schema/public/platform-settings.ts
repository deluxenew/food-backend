import { varchar, jsonb, timestamp, uuid } from 'drizzle-orm/pg-core';
import { publicSchema } from './tenants';
import { users } from './users';

/**
 * Глобальные настройки платформы (B-SA3): key-value с jsonb-значениями.
 * Тип значения валидируется реестром zod по ключу (platform-settings.dto.ts);
 * actor последней мутации — updated_by (подробный before/after — в audit_logs).
 */
export const platformSettings = publicSchema.table('platform_settings', {
  key: varchar('key', { length: 64 }).primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
});