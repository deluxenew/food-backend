import { defineConfig } from 'drizzle-kit';

/**
 * drizzle-kit используется только для генерации ДИФФ-миграций публичной схемы
 * (npm run db:generate). Стартовый набор миграций написан вручную в
 * src/database/migrations/{public,tenant} и применяется раннером db:migrate.
 * Каталог out не читается раннером — это черновики будущих диффов.
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/database/schema/public/index.ts',
  out: './drizzle-drafts/public',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/shawarma',
  },
});