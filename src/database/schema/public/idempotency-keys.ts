import { varchar, jsonb, integer, timestamp } from 'drizzle-orm/pg-core';
import { publicSchema } from './tenants';

/**
 * Идемпотентность HTTP: key = scope(tenant+platform) : route : Idempotency-Key.
 * requestHash — sha256 тела; повтор с тем же ключом+телом отдаёт сохранённый ответ.
 */
export const idempotencyKeys = publicSchema.table('idempotency_keys', {
  key: varchar('key', { length: 300 }).primaryKey(),
  requestHash: varchar('request_hash', { length: 64 }).notNull(),
  responseStatus: integer('response_status'),
  responseBody: jsonb('response_body'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});