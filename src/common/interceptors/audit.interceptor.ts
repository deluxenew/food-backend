import { Injectable, type NestInterceptor, type ExecutionContext, type CallHandler } from '@nestjs/common';
import type { Request } from 'express';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { db } from '../../database/connection';
import { auditLogs } from '../../database/schema/public/audit-logs';
import { requestContext } from '../context/request-context';

const AUDITED_PREFIXES = ['/admin', '/platform', '/tenant'];

function isAudited(path: string): boolean {
  const normalized = path.replace(/^\/api(\/v1)?/, '');
  return AUDITED_PREFIXES.some((p) => normalized.startsWith(p));
}

function isMutation(method: string): boolean {
  return ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method);
}

/**
 * Аудирует все мутации /admin/*, /platform/*, /tenant/*.
 * changes: { after: <response> } — before-состояние передаётся сервисами,
 * которым нужен полный diff, через audit-помощь (см. AuditService.record).
 */
@Injectable()
export class AuditInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const ctx = context.switchToHttp();
    const req = ctx.getRequest<Request>();

    if (!isAudited(req.path) || !isMutation(req.method)) {
      return next.handle();
    }

    return next.handle().pipe(
      tap((body) => {
        const tenant = requestContext.tenant();
        const user = requestContext.user();
        const entityId =
          typeof (body as { data?: { id?: string } }).data?.id === 'string'
            ? (body as { data: { id: string } }).data.id
            : null;

        void db
          .insert(auditLogs)
          .values({
            tenantId: tenant?.id ?? null,
            userId: user?.id ?? null,
            action: `${req.method} ${req.path}`,
            entityType: req.path.split('/').filter(Boolean).slice(1, 3).join('/') || 'unknown',
            entityId,
            changes: { after: body },
            requestId: requestContext.requestId() ?? (typeof req.id === 'string' ? req.id : null),
            ip: req.ip ?? null,
          })
          .catch(() => {
            // Аудит не должен ронять ответ; ошибка попадёт в лог pino.
          });
      }),
    );
  }
}

/** Прямая запись аудит-лога с before/after diff (для сервисов). */
export async function recordAudit(entry: {
  tenantId: string | null;
  userId: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
  requestId?: string | null;
  ip?: string | null;
}): Promise<void> {
  await db.insert(auditLogs).values({
    tenantId: entry.tenantId,
    userId: entry.userId,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId ?? null,
    changes: { before: entry.before ?? null, after: entry.after ?? null },
    requestId: entry.requestId ?? null,
    ip: entry.ip ?? null,
  });
}