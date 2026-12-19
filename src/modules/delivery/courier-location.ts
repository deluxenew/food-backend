/** Чистые правила живой геопозиции курьера (R1.1c). */
import { AppError, ErrorCode } from '../../common/errors/app-error';

export const LIVE_DELIVERY_STATUSES: readonly string[] = ['ASSIGNED', 'PICKED_UP', 'DELIVERING'];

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

/** Позицию можно слать только пока доставка активна и закреплена за курьером. */
export function assertCanTrack(input: { status: string; courierId: string | null; callerCourierId: string }): void {
  if (input.courierId !== input.callerCourierId) {
    throw new AppError(ErrorCode.NOT_FOUND, 'Назначение не найдено');
  }
  if (!LIVE_DELIVERY_STATUSES.includes(input.status)) {
    throw new AppError(ErrorCode.ORDER_INVALID_TRANSITION, 'Геопозиция доступна только для активной доставки', {
      status: input.status,
      allowed: LIVE_DELIVERY_STATUSES,
    });
  }
}
