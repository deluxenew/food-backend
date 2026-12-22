import { describe, expect, it } from 'vitest';
import { buildAllowedOrigins, isOriginAllowed, type OriginEnv } from './cors-origins';

/**
 * S3: Origin-whitelist — общий предикат CORS (main.ts) и CSRF-guard'а
 * cookie-эндпоинтов (refresh/logout). Чужой origin должен отсекаться,
 * легитимные — проходить; dev-localhost работает только в development.
 */
const BASE: OriginEnv = {
  NODE_ENV: 'production',
  PLATFORM_DOMAIN: 'shawarma.example',
  CORS_EXTRA_ORIGINS: '',
  TENANT_DOMAIN_SUFFIX: 'shops.example',
};

describe('cors-origins: buildAllowedOrigins', () => {
  it('платформенный домен + CORS_EXTRA_ORIGINS (запятая, trim, пустые игнорируются)', () => {
    const env = { ...BASE, CORS_EXTRA_ORIGINS: 'https://app.example, ,https://admin.example' };
    expect([...buildAllowedOrigins(env)].sort()).toEqual([
      'https://admin.example',
      'https://app.example',
      'https://shawarma.example',
    ]);
  });
});

describe('cors-origins: isOriginAllowed', () => {
  it('точное совпадение с whitelist — разрешено', () => {
    expect(isOriginAllowed('https://shawarma.example', buildAllowedOrigins(BASE), BASE)).toBe(true);
  });

  it('поддомен тенанта разрешён; при suffix=localhost правило выключено', () => {
    expect(isOriginAllowed('https://cafe.shops.example', buildAllowedOrigins(BASE), BASE)).toBe(true);
    expect(isOriginAllowed('https://evil.shops.example.evil.test', buildAllowedOrigins(BASE), BASE)).toBe(false);
    const local = { ...BASE, TENANT_DOMAIN_SUFFIX: 'localhost' };
    expect(isOriginAllowed('https://x.localhost', buildAllowedOrigins(local), local)).toBe(false);
  });

  it('неизвестный origin — запрещён (CSRF: чужой сайт)', () => {
    expect(isOriginAllowed('https://evil.example', buildAllowedOrigins(BASE), BASE)).toBe(false);
    expect(isOriginAllowed('https://shawarma.example.evil.test', buildAllowedOrigins(BASE), BASE)).toBe(false);
  });

  it('dev: любой localhost-порт разрешён; в production — нет', () => {
    const dev: OriginEnv = { ...BASE, NODE_ENV: 'development' };
    expect(isOriginAllowed('http://localhost:3000', buildAllowedOrigins(dev), dev)).toBe(true);
    expect(isOriginAllowed('http://localhost', buildAllowedOrigins(dev), dev)).toBe(true);
    expect(isOriginAllowed('http://localhost:3000', buildAllowedOrigins(BASE), BASE)).toBe(false);
    expect(isOriginAllowed('http://127.0.0.1:3000', buildAllowedOrigins(dev), dev)).toBe(false);
  });

  it('S11: production — поддомены тенанта только https; dev — любая схема', () => {
    const allowed = buildAllowedOrigins(BASE);
    expect(isOriginAllowed('https://cafe.shops.example', allowed, BASE)).toBe(true);
    expect(isOriginAllowed('http://cafe.shops.example', allowed, BASE)).toBe(false);
    const dev: OriginEnv = { ...BASE, NODE_ENV: 'development' };
    expect(isOriginAllowed('http://cafe.shops.example', allowed, dev)).toBe(true);
  });
});