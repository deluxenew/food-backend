import { uuid, varchar, timestamp, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { publicSchema } from './tenants';
import { tenants } from './tenants';
import { users } from './users';

/**
 * Одноразовые токены привязки Telegram (R1.2a): подписанный deep-link несёт
 * jti этой таблицы; /start помечает consumed_at (повторное использование — отказ).
 */
export const telegramLinkTokens = publicSchema.table(
  'telegram_link_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jti: uuid('jti').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }),
    role: varchar('role', { length: 32 }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('telegram_link_tokens_jti_key').on(table.jti),
    index('telegram_link_tokens_user_idx').on(table.userId, table.createdAt),
  ],
);
