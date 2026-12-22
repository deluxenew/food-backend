import { z } from 'zod';

/**
 * Zod-схема всех переменных окружения. Fail-fast: при старте процесс падает
 * с понятной ошибкой, если обязательная переменная отсутствует/невалидна.
 */
export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL обязателен'),
  REDIS_URL: z.string().min(1, 'REDIS_URL обязателен'),

  JWT_ACCESS_SECRET: z.string().min(8, 'JWT_ACCESS_SECRET минимум 8 символов'),
  JWT_ACCESS_TTL: z.string().default('15m'),
  REFRESH_TTL_DAYS: z.coerce.number().int().positive().default(7),

  PLATFORM_DOMAIN: z.string().default('localhost'),
  TENANT_DOMAIN_SUFFIX: z.string().default('localhost'),
  CORS_EXTRA_ORIGINS: z.string().default(''),

  /** Базовый URL фронтенда — из него собирается ссылка сброса пароля в письме. */
  FRONTEND_BASE_URL: z.string().default('http://localhost:3000'),
  /** Время жизни одноразового токена восстановления пароля (минуты). */
  PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().positive().default(60),

  MOCK_PAYMENTS: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),
  MOCK_PAYMENTS_AUTO: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  PAYMENTS_WEBHOOK_SECRET: z.string().default('dev-secret'),

  VAPID_PUBLIC_KEY: z.string().default(''),
  VAPID_PRIVATE_KEY: z.string().default(''),
  VAPID_SUBJECT: z.string().default('mailto:admin@example.local'),

  SMTP_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  SMTP_HOST: z.string().default(''),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_USER: z.string().default(''),
  SMTP_PASS: z.string().default(''),

  // Telegram-канал (R1.2a): пустой токен — канал выключен (mock/no-op), приложение не падает.
  TELEGRAM_BOT_TOKEN: z.string().default(''),
  TELEGRAM_BOT_USERNAME: z.string().default(''),
  /** auto: токен задан → реальный grammY, иначе mock; mock — всегда MockTransport (тесты/CI). */
  TELEGRAM_TRANSPORT: z.enum(['auto', 'mock', 'real']).default('auto'),

  SMS_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),

  UPLOAD_DIR: z.string().default('./uploads'),
  /** Публичный базовый URL API — из него строятся абсолютные URL загруженных фото. */
  API_PUBLIC_URL: z.string().default('http://localhost:4000'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  METRICS_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  RATE_LIMIT_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),

  PLATFORM_TIMEZONE: z.string().default('Europe/Moscow'),

  /** Каталог SQL-миграций (в Docker: /app/migrations). */
  MIGRATIONS_DIR: z.string().default(''),
});

export type Env = z.infer<typeof envSchema>;

/** Известно-слабые значения webhook-секрета — в production запрещены. */
const WEAK_WEBHOOK_SECRETS = new Set(['dev-secret', 'changeme', 'secret', 'test']);

/** S9: подстроки-плейсхолдеры JWT-секрета — в production запрещены. */
const WEAK_JWT_PLACEHOLDERS = ['change-me', 'changeme', 'placeholder', 'your-secret', 'replace-me', 'xxx'];

export function validateEnv(raw: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Невалидная конфигурация окружения:\n${issues}`);
  }
  const env = parsed.data;

  // S2: fail-fast в production — дефолты для платежей опасны:
  //  - MOCK_PAYMENTS=true в проде означает «оплата без провайдера» (деньги мимо кассы);
  //  - PAYMENTS_WEBHOOK_SECRET='dev-secret' позволяет ФОРГИРОВАТЬ webhook «оплата прошла».
  if (env.NODE_ENV === 'production') {
    const problems: string[] = [];
    if (env.MOCK_PAYMENTS) {
      problems.push('  - MOCK_PAYMENTS: mock-провайдер запрещён в production (явно выставьте false)');
    }
    if (env.PAYMENTS_WEBHOOK_SECRET.length < 16 || WEAK_WEBHOOK_SECRETS.has(env.PAYMENTS_WEBHOOK_SECRET.toLowerCase())) {
      problems.push('  - PAYMENTS_WEBHOOK_SECRET: в production обязателен собственный секрет ≥16 символов (не dev-дефолт)');
    }
    // S9: JWT-секрет в production — ≥32 символа (256 бит) и не плейсхолдер:
    // короткий/дефолтный секрет позволяет ФОРГИРОВАТЬ access-JWT (любая роль).
    const secret = env.JWT_ACCESS_SECRET;
    if (secret.length < 32) {
      problems.push('  - JWT_ACCESS_SECRET: в production обязателен секрет ≥32 символов');
    } else if (WEAK_JWT_PLACEHOLDERS.some((p) => secret.toLowerCase().includes(p))) {
      problems.push('  - JWT_ACCESS_SECRET: плейсхолдер (change-me/placeholder/…) — задайте собственный секрет');
    }
    if (problems.length > 0) {
      throw new Error(`Небезопасная конфигурация для production:\n${problems.join('\n')}`);
    }
  }

  return env;
}