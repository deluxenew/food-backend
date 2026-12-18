import { sql } from 'drizzle-orm';
import { uuid, varchar, boolean, timestamp } from 'drizzle-orm/pg-core';
import { publicSchema } from './tenants';
import { tenants } from './tenants';

export const userRoleEnum = publicSchema.enum('user_role', [
  'SUPER_ADMIN',
  'TENANT_OWNER',
  'MANAGER',
  'STAFF',
  'COURIER',
  'CUSTOMER',
]);

export const users = publicSchema.table(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: varchar('email', { length: 200 }).unique(),
    phone: varchar('phone', { length: 32 }).unique(),
    // CUSTOMER может быть без пароля (гостевой вход).
    passwordHash: varchar('password_hash', { length: 200 }),
    // URL аватара (O1): /uploads/avatars/<userId>.<ext>; NULL — не загружен.
    avatarUrl: varchar('avatar_url', { length: 500 }),
    // Telegram (R1.2a): привязанный chatId; NULL — не привязан. Наружу не отдаётся.
    telegramChatId: varchar('telegram_chat_id', { length: 64 }),
    name: varchar('name', { length: 200 }).notNull(),
    role: userRoleEnum('role').notNull(),
    // NULL только для SUPER_ADMIN (проверяется CHECK в миграции).
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'set null' }),
    isActive: boolean('is_active').notNull().default(true),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    sql`CHECK (((${table.role} = 'SUPER_ADMIN') AND ${table.tenantId} IS NULL) OR ((${table.role} <> 'SUPER_ADMIN') AND ${table.tenantId} IS NOT NULL))`,
  ],
);