/**
 * S3: единый источник истины про Origin-whitelist.
 *
 * Используется в двух местах, чтобы предикат не разъезжался:
 *  - CORS в main.ts (какие origins вообще могут ходать в API с credentials);
 *  - CSRF-guard cookie-эндпоинтов /auth/refresh и /auth/logout
 *    (src/common/guards/cookie-csrf.guard.ts): если Origin прислан — он должен
 *    быть в том же whitelist. Cross-site POST от браузера ВСЕГДА несёт Origin,
 *    поэтому чужой сайт с чужого origin отбрасывается даже при наличии
 *    кастомного заголовка.
 */

/** Поля env, нужные предикату (структурная типизация — Env подходит целиком). */
export interface OriginEnv {
  NODE_ENV: string;
  PLATFORM_DOMAIN: string;
  CORS_EXTRA_ORIGINS: string;
  TENANT_DOMAIN_SUFFIX: string;
}

/** Явный whitelist: платформенный домен + CORS_EXTRA_ORIGINS (через запятую). */
export function buildAllowedOrigins(env: OriginEnv): Set<string> {
  const origins = new Set<string>([`https://${env.PLATFORM_DOMAIN}`]);
  for (const extra of env.CORS_EXTRA_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)) {
    origins.add(extra);
  }
  return origins;
}

/**
 * Predикат допуска origin:
 *  - точное совпадение с whitelist;
 *  - поддомены тенантов *.${TENANT_DOMAIN_SUFFIX} (не для 'localhost');
 *    S11: в production — ТОЛЬКО https:// (http-поддомен перехватываем/MITM'able);
 *  - development: любой http://localhost[:порт] (dev-фронтенд на другом порту).
 */
export function isOriginAllowed(origin: string, allowed: Set<string>, env: OriginEnv): boolean {
  if (allowed.has(origin)) return true;
  if (
    env.TENANT_DOMAIN_SUFFIX &&
    env.TENANT_DOMAIN_SUFFIX !== 'localhost' &&
    origin.endsWith(`.${env.TENANT_DOMAIN_SUFFIX}`)
  ) {
    // S11: production — поддомены только по https; dev — любая схема (локальный запуск без TLS).
    if (env.NODE_ENV === 'production') return origin.startsWith('https://');
    return true;
  }
  return env.NODE_ENV === 'development' && /^http:\/\/localhost(:\d+)?$/.test(origin);
}