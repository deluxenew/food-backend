import { booleanPointInPolygon } from '@turf/boolean-point-in-polygon';
import type { Point, Polygon } from 'geojson';
import type { GeoPoint } from './haversine';

/** GeoJSON Polygon из tenant_settings.delivery_zone. */
export interface DeliveryZoneJson {
  type: 'Polygon';
  coordinates: number[][][];
}

/**
 * Точка внутри зоны доставки? @turf/boolean-point-in-polygon (внешняя чисто
 * функция; типы GeoJSON — из того же пакета). Некорректная зона → false.
 */
export function isInsideDeliveryZone(point: GeoPoint, zone: unknown): boolean {
  if (!zone || typeof zone !== 'object') return false;
  const candidate = zone as Partial<DeliveryZoneJson>;
  if (candidate.type !== 'Polygon' || !Array.isArray(candidate.coordinates)) return false;
  try {
    const turfPoint: Point = { type: 'Point', coordinates: [point.lon, point.lat] };
    const turfPolygon: Polygon = { type: 'Polygon', coordinates: candidate.coordinates as number[][][] };
    return booleanPointInPolygon(turfPoint, turfPolygon);
  } catch {
    return false;
  }
}