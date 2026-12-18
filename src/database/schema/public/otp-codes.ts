import { uuid, varchar, integer, timestamp, index } from 'drizzle-orm/pg-core';
import { publicSchema } from './tenants';

/**
 * Одноразовые OTP-коды входа клиента (R1.2b): код — 6 цифр, в БД только
 * sha256(salt:code); TTL 5 мин, попыток ≤5, consumed — после успешного verify.
 */
export const otpCodes = publicSchema.table(
  'otp_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Нормализованный идентификатор: телефон (+7…) или email (lowercase). */
    identifier: varchar('identifier', { length: 200 }).notNull(),
    codeHash: varchar('code_hash', { length: 64 }).notNull(),
    codeSalt: varchar('code_salt', { length: 64 }).notNull(),
    channel: varchar('channel', { length: 20 }).notNull(),
    purpose: varchar('purpose', { length: 32 }).notNull().default('customer_entry'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('otp_codes_identifier_purpose_idx').on(table.identifier, table.purpose, table.createdAt)],
);
