/**
 * R1.1c (Prompts 18): последняя точка курьера только в Redis, TTL 120 с.
 * История трека НЕ сохраняется (приватность); ключ включает тенант и доставку.
 */
import { redis } from '../../database/redis';
import { COURIER_LOCATION_TTL_SECONDS, type CourierPoint } from '../geo/courier-location';

export function courierLocationKey(tenantId: string, deliveryId: string): string {
  return `courier:location:${tenantId}:${deliveryId}`;
}

export async function saveCourierLocation(
  tenantId: string,
  deliveryId: string,
  point: CourierPoint,
): Promise<void> {
  await redis.set(courierLocationKey(tenantId, deliveryId), JSON.stringify(point), 'EX', COURIER_LOCATION_TTL_SECONDS);
}

export async function readCourierLocation(
  tenantId: string,
  deliveryId: string,
): Promise<CourierPoint | null> {
  const raw = await redis.get(courierLocationKey(tenantId, deliveryId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as CourierPoint;
  } catch {
    return null;
  }
}
