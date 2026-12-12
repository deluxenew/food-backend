import { uuid, varchar, text, boolean, timestamp } from 'drizzle-orm/pg-core';
import { publicSchema } from './tenants';

/** Шаблоны уведомлений: плейсхолдеры {{orderNumber}} и т.п., простой собственный рендер. */
export const notificationTemplates = publicSchema.table('notification_templates', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: varchar('slug', { length: 100 }).notNull().unique(),
  titleTemplate: text('title_template').notNull(),
  bodyTemplate: text('body_template').notNull(),
  // Каналы: PUSH/EMAIL/SMS (text[], без enum — легко расширять).
  channels: text('channels').array().notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});