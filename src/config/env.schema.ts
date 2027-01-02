import { z } from 'zod';

/**
 * Zod-схема всех переменных окружения. Fail-fast: при старте процесс падает
 * с понятной ошибкой, если обязательная переменная отсутствует/невалидна.
 */
const envSchemaBase = z.object({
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

  /** Провайдер хранилища файлов: 'local' (диск UPLOAD_DIR) или 'yandex_cloud' (Object Storage). */
  STORAGE_PROVIDER: z.enum(['local', 'yandex_cloud']).default('local'),
  /** Бакет Яндекс.Облако Object Storage ( Shawarma-platform: shawarma-platform-files). */
  YANDEX_CLOUD_BUCKET: z.string().min(1).optional(),
  YANDEX_CLOUD_REGION: z.string().default('ru-central1'),
  YANDEX_CLOUD_ENDPOINT: z.string().url().default('https://storage.yandexcloud.net'),
  /** Ключ сервис-аккаунта platform-storage-service (роль storage.editor). */
  YANDEX_CLOUD_ACCESS_KEY_ID: z.string().optional(),
  YANDEX_CLOUD_SECRET_ACCESS_KEY: z.string().optional(),
  /** Фаза 5: токен сервис-аккаунта с ролью billing.viewer — мониторинг баланса
   *  Billing API (cron 09:00). Не задан → ежедневная проверка пропускается. */
  YANDEX_CLOUD_BILLING_TOKEN: z.string().optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  METRICS_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  RATE_LIMIT_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),
  /** T08: максимум попыток обработки outbox-события до пометки dead (status='dead'). */
  OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().positive().default(10),

  // --- K1 «Ответственная доставка»: гео-валидация рабочей зоны курьера ---
  /** Максимум уникальных вершин полигона рабочей зоны (включительно). */
  ZONE_MAX_VERTICES: z.coerce.number().int().min(3).max(256).default(64),
  /** Максимальная площадь рабочей зоны курьера, км² (сферическая формула). */
  ZONE_MAX_AREA_KM2: z.coerce.number().positive().max(10000).default(50),

  // --- K2 «Ответственная доставка»: гео-presence, watchdog, антифрод (docs/courier-env.md) ---
  /** Свежесть geo-presence курьера (секунды): готовность/кандидаты диспетчеризации. */
  GEO_FRESHNESS_SECONDS: z.coerce.number().int().min(10).max(600).default(60),
  /** Гео-молчание с активным заказом (секунды) → алерт владельцу и клиенту. */
  GEO_ALERT_SECONDS: z.coerce.number().int().min(30).max(3600).default(180),
  /** Порог антифрода: скорость между двумя точками presence, км/ч. */
  SPEED_ANOMALY_KMH: z.coerce.number().int().min(30).max(500).default(150),

  /** S11: Swagger /api/docs. '' (default) — auto: в production выключен, иначе включён; 'true'/'false' — явно. */
  SWAGGER_ENABLED: z.string().default(''),
  /** S11: Express trust proxy — ТОЛЬКО за доверенным реверс-прокси: число hops / true / false / '' (не задавать). */
  TRUST_PROXY: z.string().default(''),

  PLATFORM_TIMEZONE: z.string().default('Europe/Moscow'),

  /** Каталог SQL-миграций (в Docker: /app/migrations). */
  MIGRATIONS_DIR: z.string().default(''),
});

/**
 * superRefine: при STORAGE_PROVIDER=yandex_cloud все YANDEX_CLOUD_* обязательны
 * (иначе провайдер не сможет ни загрузить, ни подписать ссылку — fail-fast на старте).
 */
export const envSchema = envSchemaBase.superRefine((env, ctx) => {
  if (env.STORAGE_PROVIDER !== 'yandex_cloud') return;
  const required = ['YANDEX_CLOUD_BUCKET', 'YANDEX_CLOUD_ACCESS_KEY_ID', 'YANDEX_CLOUD_SECRET_ACCESS_KEY'] as const;
  for (const name of required) {
    if (!env[name]) {
      ctx.addIssue({ code: 'custom', path: [name], message: `${name} обязателен при STORAGE_PROVIDER=yandex_cloud` });
    }
  }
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

  // S11: fail-fast на кривой TRUST_PROXY при старте (не в момент первого запроса).
  parseTrustProxy(env.TRUST_PROXY);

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

/**
 * S11: разрешение Swagger /api/docs.
 * Явное значение приоритетно; '' (default) — auto: в production ВЫКЛЮЧЕН,
 * в development/test включён (API-доки не должны светиться в проде).
 */
export function resolveSwaggerEnabled(env: Pick<Env, 'NODE_ENV' | 'SWAGGER_ENABLED'>): boolean {
  if (env.SWAGGER_ENABLED === 'true') return true;
  if (env.SWAGGER_ENABLED === 'false') return false;
  return env.NODE_ENV !== 'production';
}

/**
 * S11: парсинг TRUST_PROXY: '' → null (express-дефолт не трогаем),
 * 'true'/'false' → boolean, иначе целое ≥ 0 (число hops доверенных прокси).
 * Мусор → throw (validateEnv вызывает при старте — fail-fast).
 */
export function parseTrustProxy(raw: string): number | boolean | null {
  const v = raw.trim();
  if (v === '') return null;
  if (v === 'true') return true;
  if (v === 'false') return false;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error('TRUST_PROXY: целое число (hops), true, false или пусто (не задавать)');
  }
  return n;
}

/**
 * T14.8: JWT_ACCESS_TTL ('15m' по умолчанию) → секунды для поля `expiresIn`
 * в ответах auth (login/refresh/register). Формат: число секунд ('900') или
 * 'N' + суффикс s/m/h/d ('30s', '15m', '2h', '1d'). Непонятное значение →
 * фолбэк 900 (дефолт backend 15 минут): ответ не должен падать из-за
 * косметики env — сам токен подписывается тем же JWT_ACCESS_TTL как есть.
 */
export function parseAccessTtlSeconds(raw: string): number {
  const v = raw.trim();
  const m = /^(\d+)(s|m|h|d)?$/.exec(v);
  if (m) {
    const n = Number(m[1]);
    const unit = m[2] ?? 's';
    const mult = unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 86_400;
    if (n > 0) return n * mult;
  }
  return 900;
}