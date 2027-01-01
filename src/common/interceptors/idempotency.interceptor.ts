import {
  Injectable,
  type NestInterceptor,
  type ExecutionContext,
  type CallHandler,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request, Response } from 'express';
import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { Observable, of } from 'rxjs';
import { tap } from 'rxjs/operators';
import { db } from '../../database/connection';
import { idempotencyKeys } from '../../database/schema/public/idempotency-keys';
import { AppError, ErrorCode } from '../errors/app-error';
import { requestContext } from '../context/request-context';
import { IDEMPOTENT_KEY } from '../decorators/idempotent.decorator';
import { type JwtPayloadShape } from '../decorators/public.decorator';
import { JWT_VERIFY_OPTIONS } from '../auth/jwt-options';

const KEY_HEADER = 'idempotency-key';
const TTL_HOURS = 24;

/**
 * T03: скоуп вызывающего для ключа идемпотентности (чистая функция —
 * юнит-тесты idempotency-scope.spec.ts). Приоритет:
 *  1. userId — `u:<id>`: стабилен между ротациями access-токена (silent
 *     refresh), поэтому ретрай с тем же ключом ПОСЛЕ refresh получает
 *     сохранённый ответ, а не создаёт дубль. Дыра старого скоупа
 *     sha256(Authorization): любое обновление токена меняло заголовок →
 *     скоуп менялся → легитимный ретрай промахивался по replay.
 *  2. sha256 заголовка Authorization (16 hex, сам токен не храним) —
 *     фолбэк S14 для нерезолвимого/просроченного токена.
 *  3. 'anon' — общий скоуп анонимных вызывающих (остаточный риск: два
 *     анонима с одинаковым ИЗВЕСТНЫМ ключом+телом; угадывание ключа
 *     ≤128 случайных символов нереалистично — зафиксировано в security.md).
 */
export function callerScopeOf(userId: string | null | undefined, authHeader: unknown): string {
  if (userId) return `u:${userId}`;
  if (typeof authHeader === 'string' && authHeader.length > 0) {
    return createHash('sha256').update(authHeader).digest('hex').slice(0, 16);
  }
  return 'anon';
}

/**
 * Idempotency-Key для POST /orders и /payments/create-intent:
 * тот же ключ + то же тело → сохранённый ответ; другое тело → 409 IDEMPOTENCY_CONFLICT.
 * S14: ключ скоупится по вызывающему (userId из проверенного JWT — T03;
 * sha256 Authorization-заголовка как фолбэк; анонимные — общий скоуп 'anon') —
 * чужой replay чужого ответа невозможен, а ротация access-токена (silent
 * refresh) больше не ломает легитимный replay.
 *
 * Жизненный цикл ключа:
 *  - ответ сохраняется на res 'finish' (финальный statusCode) — replay
 *    отдаёт ровно тот же wire-ответ (с envelope, включая пустые тела);
 *  - ошибка хендлера ОСВОБОЖДАЕТ ключ (удаление строки) — ретрай с тем же
 *    ключом+телом становится новой попыткой, а не вечным 409;
 *  - «обрабатывается» (responseStatus IS NULL, ответ ещё не сохранён) → 409 CONFLICT;
 *  - брошенный запрос (клиент отключился) освободится cleanup-джобом по TTL.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
  ) {}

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
    // S14/T03: ключ скоупится по вызывающему. Без этого чужой replay с тем же
    // ключом+телом получал сохранённый ОТВЕТ другого вызывающего (данные его
    // заказа), а 409 IDEMPOTENCY_CONFLICT зондировал занятость ключа между
    // callers. T03: скоуп = userId (стабилен между ротациями токена), а не
    // sha256(Authorization) — старый скоуп менялся при каждом silent refresh,
    // и легитимный ретрай после refresh создавал дубль заказа вместо replay.
    const callerScope = this.resolveCallerScope(req);
    const compositeKey = `${scope}:${req.route?.path ?? req.path}:${callerScope}:${key}`;
    const requestHash = createHash('sha256').update(req.rawBody ?? JSON.stringify(req.body ?? {})).digest('hex');

    const existing = await db.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, compositeKey)).limit(1);

    if (existing[0]) {
      if (existing[0].requestHash !== requestHash) {
        throw new AppError(ErrorCode.IDEMPOTENCY_CONFLICT, 'Ключ идемпотентности уже использован с другим телом запроса');
      }
      // Маркер завершённости — responseStatus IS NOT NULL (в процессе — null).
      // Пустой ответ (void-хендлер) хранится как responseBody null — replay
      // всё равно отдаёт сохранённый статус без тела.
      if (existing[0].responseStatus !== null) {
        res.status(existing[0].responseStatus);
        const saved = existing[0].responseBody;
        if (saved === null || saved === undefined) {
          res.send();
        } else {
          res.json(saved);
        }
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
      // Нарушение уникальности (SQLSTATE 23505): запрос с этим ключом уже
      // обрабатывается. Drizzle может оборачивать pg-ошибку — проверяем code
      // и цепочку cause (помимо собственного message).
      const cause = err instanceof Error ? err.cause : undefined;
      const code = (err as { code?: unknown } | null)?.code;
      const causeCode = cause instanceof Error ? (cause as { code?: unknown }).code : undefined;
      const causeMessage = cause instanceof Error ? cause.message : '';
      const message = err instanceof Error ? err.message : '';
      if (
        code === '23505' ||
        causeCode === '23505' ||
        message.includes('duplicate key') ||
        message.includes('unique') ||
        causeMessage.includes('duplicate key')
      ) {
        throw new AppError(ErrorCode.CONFLICT, 'Запрос с этим ключом уже обрабатывается');
      }
      throw err;
    }

    // Сохраняем ответ на res 'finish': statusCode к этому моменту финальный
    // (в tap() статус мог ещё не установлен). Guard'ы: только наша строка
    // (key+requestHash) и только незавершённая (responseStatus IS NULL).
    let completedBody: unknown;
    let failed = false;
    res.once('finish', () => {
      if (failed) return;
      void db
        .update(idempotencyKeys)
        .set({ responseStatus: res.statusCode, responseBody: completedBody ?? null })
        .where(
          and(
            eq(idempotencyKeys.key, compositeKey),
            eq(idempotencyKeys.requestHash, requestHash),
            isNull(idempotencyKeys.responseStatus),
          ),
        )
        .catch(() => undefined);
    });

    return next.handle().pipe(
      tap({
        next: (body) => {
          completedBody = body;
        },
        error: () => {
          // Ошибка хендлера: ключ освобождается — запрос не привёл к результату,
          // ретрай с тем же ключом+телом будет новой попыткой (не 409).
          // Если бы persist уже прошёл (responseStatus не null) — guard ниже
          // не удалит завершённую строку.
          failed = true;
          void db
            .delete(idempotencyKeys)
            .where(
              and(
                eq(idempotencyKeys.key, compositeKey),
                eq(idempotencyKeys.requestHash, requestHash),
                isNull(idempotencyKeys.responseStatus),
              ),
            )
            .catch(() => undefined);
        },
      }),
    );
  }

  /**
   * T03: резолв userId вызывающего. POST /orders — @Public (гость + персонал),
   * JwtAuthGuard его пропускает и request context не заполняет, поэтому
   * интерцептор верифицирует Bearer-токен сам (S9: строгий HS256 + iss/aud).
   * Невалидный/просроченный токен → userId null → фолбэк S14 (sha256
   * заголовка). context.user приоритетнее — на не-public роутах его ставит
   * JwtAuthGuard (тот же токен уже проверен, повторной верификации нет).
   */
  private resolveCallerScope(req: Request): string {
    const auth = req.headers.authorization;
    const bearer = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : '';
    let userId = requestContext.user()?.id ?? null;
    if (!userId && bearer) {
      try {
        userId = this.jwt.verify<JwtPayloadShape>(bearer, JWT_VERIFY_OPTIONS).sub ?? null;
      } catch {
        userId = null;
      }
    }
    return callerScopeOf(userId, auth);
  }
}