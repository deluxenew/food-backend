import { Injectable, type NestInterceptor, type ExecutionContext, type CallHandler } from '@nestjs/common';
import { Observable } from 'rxjs';
import { AppError, ErrorCode } from '../errors/app-error';

const DEFAULT_TIMEOUT_MS = 15_000;

/** Глобальный 15с таймаут на обработчик (не для тяжёлых long-poll роутов). */
@Injectable()
export class TimeoutInterceptor implements NestInterceptor {
  private readonly timeoutMs = DEFAULT_TIMEOUT_MS;

  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return new Observable<unknown>((subscriber) => {
      const timer = setTimeout(() => {
        subscriber.error(new AppError(ErrorCode.TIMEOUT, 'Превышен таймаут обработки запроса'));
      }, this.timeoutMs);

      const subscription = next.handle().subscribe({
        next: (value) => subscriber.next(value),
        error: (err) => subscriber.error(err),
        complete: () => subscriber.complete(),
      });

      return () => {
        clearTimeout(timer);
        subscription.unsubscribe();
      };
    });
  }
}