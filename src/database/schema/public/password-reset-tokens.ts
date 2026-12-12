import { uuid, varchar, timestamp } from 'drizzle-orm/pg-core';
import { publicSchema } from './tenants';
import { users } from './users';

/**
 * Одноразовые токены восстановления пароля: в БД хранится sha256-хеш.
 * На каждый запрос старый токен пользователя удаляется — валиден только последний.
 */
export const passwordResetTokens = publicSchema.table('password_reset_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: varchar('token_hash', { length: 64 }).notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});