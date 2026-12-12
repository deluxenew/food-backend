import { AppError, ErrorCode } from '../../common/errors/app-error';
import type { orderStatusEnum } from '../../database/schema/tenant/orders';

export type OrderStatus = (typeof orderStatusEnum.enumValues)[number];

/**
 * Чистая машина состояний заказа (без БД/DI — тестируется юнитами).
 * DELIVERY-специфика (курьер назначен и т.п.) проверяется сервисом отдельно.
 */
export const ORDER_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  CREATED: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['COOKING', 'CANCELLED'],
  COOKING: ['READY', 'CANCELLED'],
  READY: ['DELIVERING', 'COMPLETED', 'CANCELLED'],
  DELIVERING: ['COMPLETED', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
};

export function assertTransition(from: OrderStatus, to: OrderStatus): void {
  if (!ORDER_TRANSITIONS[from].includes(to)) {
    throw new AppError(
      ErrorCode.ORDER_INVALID_TRANSITION,
      `Недопустимый переход заказа: ${from} → ${to}`,
      { from, to, allowed: ORDER_TRANSITIONS[from] },
    );
  }
}

/** Колонка-таймстемп, проставляемая при переходе в статус. */
export function timestampFieldFor(status: OrderStatus): 'confirmedAt' | 'cookingAt' | 'readyAt' | 'completedAt' | 'cancelledAt' | null {
  switch (status) {
    case 'CONFIRMED':
      return 'confirmedAt';
    case 'COOKING':
      return 'cookingAt';
    case 'READY':
      return 'readyAt';
    case 'COMPLETED':
      return 'completedAt';
    case 'CANCELLED':
      return 'cancelledAt';
    default:
      return null;
  }
}

/** Статусы, из которых заказ ещё "в работе" (участвует в очереди/доставке). */
export const ACTIVE_ORDER_STATUSES: readonly OrderStatus[] = ['CREATED', 'CONFIRMED', 'COOKING', 'READY', 'DELIVERING'];

export function isActiveStatus(status: OrderStatus): boolean {
  return ACTIVE_ORDER_STATUSES.includes(status);
}