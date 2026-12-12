import { uuid, varchar, timestamp, inet } from 'drizzle-orm/pg-core';
import { publicSchema } from './tenants';
import { users } from './users';

/**
 * Opaque refresh-токены: в БД хранится sha256-хеш. family_id — группа токенов
 * одной сессии; при reuse отозванного токена revoke'ится вся family.
 */
export const refreshTokens = publicSchema.table('refresh_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: varchar('token_hash', { length: 64 }).notNull().unique(),
  familyId: uuid('family_id').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  replacedBy: uuid('replaced_by'),
  userAgent: varchar('user_agent', { length: 300 }),
  ip: inet('ip'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});