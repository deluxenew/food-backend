/** Общие правила живой геопозиции курьера (R1.1c, Prompts 18): без персистентной истории. */
import { AppError, ErrorCode } from '../errors/app-error';

export const COURIER_LOCATION_TTL_SECONDS = 120;
export const COURIER_LOCATION_THROTTLE_MS = 5_000;
/** Литеральный tuple: типизация inArray по pgEnum-колонке статуса доставки (K2). */
export const LIVE_DELIVERY_STATUSES = ['ASSIGNED', 'PICKED_UP', 'DELIVERING'] as const;

export interface CourierPoint {
  orderId: string;
  lat: number;
  lon: number;
  recordedAt: string;
}

export function isValidCoordinate(lat: number, lon: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

/** Точку может опубликовать только владелец активного назначения. */
export function assertCanTrack(input: { status: string; courierId: string | null; callerCourierId: string }): void {
  if (input.courierId !== input.callerCourierId) {
    throw new AppError(ErrorCode.NOT_FOUND, 'Назначение не найдено');
  }
  if (!(LIVE_DELIVERY_STATUSES as readonly string[]).includes(input.status)) {
    throw new AppError(ErrorCode.ORDER_INVALID_TRANSITION, 'Геопозиция доступна только для активной доставки', {
      status: input.status,
      allowed: LIVE_DELIVERY_STATUSES,
    });
  }
}
