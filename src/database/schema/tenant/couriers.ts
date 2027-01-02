import { pgTable, pgEnum, uuid, varchar, integer, timestamp, boolean, jsonb, text } from 'drizzle-orm/pg-core';

export const courierStatusEnum = pgEnum('courier_status', ['AVAILABLE', 'DELIVERING', 'OFFLINE']);

/** K1: статус допуска курьера (заявка → решение владельца). */
export const courierApprovalEnum = pgEnum('courier_approval', ['PENDING', 'APPROVED', 'REJECTED', 'BLOCKED']);

/** K1: способ передвижения (влияет на оценку ETA в K2+). */
export const transportTypeEnum = pgEnum('transport_type', ['FOOT', 'BICYCLE', 'CAR']);

export const couriers = pgTable('couriers', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  // Связь с public.users (роль COURIER) — опциональна.
  userId: uuid('user_id'),
  name: varchar('name', { length: 200 }).notNull(),
  phone: varchar('phone', { length: 32 }).notNull(),
  status: courierStatusEnum('status').notNull().default('AVAILABLE'),
  currentOrderId: uuid('current_order_id'),
  // Ручная коррекция рейтинга владельцем (сотые: 480 = 4.80). null — авто по оценкам.
  ratingOverrideHundredths: integer('rating_override_hundredths'),
  // --- K1: допуск, зона и готовность ---
  approval: courierApprovalEnum('approval').notNull().default('PENDING'),
  workReady: boolean('work_ready').notNull().default(false),
  // Рабочая зона курьера — GeoJSON Polygon (см. common/geo/work-zone).
  workZone: jsonb('work_zone'),
  transportType: transportTypeEnum('transport_type').notNull().default('FOOT'),
  // Версия принятой оферты (сейчас только 'v1'); agreedAt — фиксация акцепта.
  agreementVersion: varchar('agreement_version', { length: 16 }),
  agreedAt: timestamp('agreed_at', { withTimezone: true }),
  approvedBy: uuid('approved_by'),
  approvedAt: timestamp('approved_at', { withTimezone: true }),
  // Последняя причина решения: отказ (reject) или блокировка (block);
  // одобрение/разблокировка сбрасывают в null.
  blockedReason: text('blocked_reason'),
  zoneUpdatedAt: timestamp('zone_updated_at', { withTimezone: true }),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
