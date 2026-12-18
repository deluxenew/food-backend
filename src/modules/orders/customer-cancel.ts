/** Чистые правила отмены заказа клиентом (R1.5a): окно, статусы, причина. */
import { AppError, ErrorCode } from '../../common/errors/app-error';
import type { OrderStatus } from './order-state-machine';

export const CANCEL_WINDOW_DEFAULT_MIN = 5;
export const CANCEL_REASON_MAX = 200;
/** Статусы, из которых клиент может отменить заказ. */
export const CUSTOMER_CANCEL_STATUSES: readonly OrderStatus[] = ['CREATED', 'CONFIRMED'];

/** Окно из tenant_settings.cancel_settings.jsonb (защита от мусорных данных). */
export function cancelWindowMin(raw: unknown): number {
  if (!raw || typeof raw !== 'object') return CANCEL_WINDOW_DEFAULT_MIN;
  const value = (raw as Record<string, unknown>)['cancelWindowMin'];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1440) {
    return CANCEL_WINDOW_DEFAULT_MIN;
  }
  return value;
}

export function assertCancellable(
  input: { status: OrderStatus; createdAt: Date; reason: string; version?: number; currentVersion: number },
  windowMinutes: number,
  now: Date = new Date(),
): void {
  if (!CUSTOMER_CANCEL_STATUSES.includes(input.status)) {
    throw new AppError(ErrorCode.ORDER_INVALID_TRANSITION, 'Отмена доступна только для созданного/подтверждённого заказа', {
      from: input.status,
      allowed: CUSTOMER_CANCEL_STATUSES,
    });
  }
  if (now.getTime() - input.createdAt.getTime() > windowMinutes * 60_000) {
    throw new AppError(ErrorCode.ORDER_INVALID_TRANSITION, 'Окно отмены истекло');
  }
  if (input.reason.trim().length < 1 || input.reason.length > CANCEL_REASON_MAX) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, `Причина отмены: 1–${CANCEL_REASON_MAX} символов`);
  }
  if (input.version !== undefined && input.currentVersion !== input.version) {
    throw new AppError(ErrorCode.ORDER_VERSION_CONFLICT, 'Заказ уже изменён', { currentVersion: input.currentVersion });
  }
}
