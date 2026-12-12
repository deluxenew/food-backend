import { Injectable, type NestInterceptor, type ExecutionContext, type CallHandler } from '@nestjs/common';
import { map, type Observable } from 'rxjs';

/**
 * Единый success-конверт: { data } либо { data, meta } (пагинация).
 * Контроллеры, которые уже вернули { data, ... }, проходят без изменений.
 * undefined/null (пустые 204, replay из IdempotencyInterceptor) не трогаем.
 */
@Injectable()
export class EnvelopeInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      map((body) => {
        if (body === undefined || body === null) return body;
        if (typeof body === 'object' && 'data' in body) return body;
        return { data: body };
      }),
    );
  }
}