import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { eq } from 'drizzle-orm';
import { db } from '../../database/connection';
import { tenants } from '../../database/schema/public/tenants';
import { AppError, ErrorCode } from '../errors/app-error';
import { requestContext } from '../context/request-context';
import { configuration } from '../../config/configuration';

const TENANT_PATH_PREFIXES = ['/menu', '/orders', '/client', '/admin', '/tenant', '/ads', '/courier', '/payments', '/notifications'];

/** Имя схемы из БД проходит regex-валидацию перед интерполяцией в SQL. */
export const SCHEMA_NAME_PATTERN = /^tenant_[a-z0-9_]{1,48}$/;

export function isTenantPath(path: string): boolean {
  // Путь может идти с префиксом /api/v1 (зависит от порядка middleware).
  const normalized = path.replace(/^\/api(\/v1)?/, '');
  return TENANT_PATH_PREFIXES.some((p) => normalized === p || normalized.startsWith(`${p}/`));
}

export function slugFromSubdomain(host: string | undefined, suffix: string): string | null {
  if (!host) return null;
  const hostname = host.split(':')[0]!.toLowerCase();
  if (!hostname.endsWith(`.${suffix}`)) return null;
  const slug = hostname.slice(0, -(suffix.length + 1));
  if (!slug || slug === 'www' || slug.includes('.')) return null;
  return slug;
}

@Injectable()
export class TenantResolutionMiddleware implements NestMiddleware {
  async use(req: Request, _res: Response, next: NextFunction): Promise<void> {
    // Внутри смонтированного роутера Express переписывает req.url (остаток после
    // mount-пути, baseUrl держит сам mount). originalUrl неизменяем — pathname берём из него.
    const pathname = req.originalUrl.split('?')[0]!;

    // Вебхуки платёжных провайдеров: тенант не несётся заголовками,
    // а определяется по providerPaymentId (см. PaymentsWebhookController).
    if (pathname.replace(/^\/api(\/v1)?/, '').startsWith('/payments/webhooks/')) {
      next();
      return;
    }

    if (!isTenantPath(pathname)) {
      next();
      return;
    }

    const env = configuration();
    const subdomainSlug = slugFromSubdomain(req.headers.host, env.TENANT_DOMAIN_SUFFIX);
    const headerSlug = typeof req.headers['x-tenant-slug'] === 'string' ? req.headers['x-tenant-slug'] : null;
    // ?tenant= — только в development (иначе — раскрытие чужих тенантов в проде).
    const queryTenant = (req.query as Record<string, unknown>).tenant;
    const querySlug = env.NODE_ENV === 'development' && typeof queryTenant === 'string' ? queryTenant : null;

    const slug = subdomainSlug ?? headerSlug ?? querySlug;
    if (!slug) {
      throw new AppError(ErrorCode.TENANT_NOT_FOUND, 'Тенант не указан (поддомен, X-Tenant-Slug или ?tenant=)');
    }

    const [tenant] = await db
      .select({ id: tenants.id, slug: tenants.slug, schemaName: tenants.schemaName, plan: tenants.plan, status: tenants.status })
      .from(tenants)
      .where(eq(tenants.slug, slug))
      .limit(1);

    if (!tenant) {
      throw new AppError(ErrorCode.TENANT_NOT_FOUND, `Тенант "${slug}" не найден`);
    }
    if (!SCHEMA_NAME_PATTERN.test(tenant.schemaName)) {
      // Защита в глубину: интерполируем в search_path только валидное имя схемы.
      throw new AppError(ErrorCode.TENANT_NOT_FOUND, `Тенант "${slug}" повреждён`);
    }

    requestContext.setTenant(tenant);
    next();
  }
}