import {
  Injectable,
  type NestInterceptor,
  type ExecutionContext,
  type CallHandler,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Observable, of } from 'rxjs';
import { tap } from 'rxjs/operators';
import { db } from '../../database/connection';
import { idempotencyKeys } from '../../database/schema/public/idempotency-keys';
import { AppError, ErrorCode } from '../errors/app-error';
import { requestContext } from '../context/request-context';
import { IDEMPOTENT_KEY } from '../decorators/idempotent.decorator';

const KEY_HEADER = 'idempotency-key';
const TTL_HOURS = 24;

/**
 * Idempotency-Key для POST /orders и /payments/create-intent:
 * тот же ключ + то же тело → сохранённый ответ; другое тело → 409 IDEMPOTENCY_CONFLICT.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const marked = this.reflector.getAllAndOverride<boolean>(IDEMPOTENT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!marked) return next.handle();

    const ctx = context.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();

    const header = req.headers[KEY_HEADER];
    const key = typeof header === 'string' ? header.trim() : '';
    if (!key || key.length > 128) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, `Заголовок ${KEY_HEADER} обязателен (≤128 символов)`);
    }

    const tenant = requestContext.tenant();
    const scope = tenant?.id ?? 'platform';
    const compositeKey = `${scope}:${req.route?.path ?? req.path}:${key}`;
    const requestHash = createHash('sha256').update(req.rawBody ?? JSON.stringify(req.body ?? {})).digest('hex');

    const existing = await db.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, compositeKey)).limit(1);

    if (existing[0]) {
      if (existing[0].requestHash !== requestHash) {
        throw new AppError(ErrorCode.IDEMPOTENCY_CONFLICT, 'Ключ идемпотентности уже использован с другим телом запроса');
      }
      if (existing[0].responseBody !== null && existing[0].responseStatus !== null) {
        // Replay: отдаём сохранённый ответ, хендлер не выполняется.
        res.status(existing[0].responseStatus).json(existing[0].responseBody);
        return of(undefined);
      }
      throw new AppError(ErrorCode.CONFLICT, 'Запрос с этим ключом уже обрабатывается');
    }

    try {
      await db.insert(idempotencyKeys).values({
        key: compositeKey,
        requestHash,
        responseStatus: null,
        responseBody: null,
        expiresAt: new Date(Date.now() + TTL_HOURS * 3600_000),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      if (message.includes('duplicate key') || message.includes('unique')) {
        throw new AppError(ErrorCode.CONFLICT, 'Запрос с этим ключом уже обрабатывается');
      }
      throw err;
    }

    return next.handle().pipe(
      tap((body) => {
        void db
          .update(idempotencyKeys)
          .set({ responseStatus: res.statusCode, responseBody: body ?? null })
          .where(and(eq(idempotencyKeys.key, compositeKey), eq(idempotencyKeys.requestHash, requestHash)))
          .catch(() => undefined);
      }),
    );
  }
}