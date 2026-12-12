/**
 * Собственный haversine (без внешних зависимостей): расстояние между
 * точками в метрах. Формула стандартная, R = 6371000 м.
 */
const EARTH_RADIUS_M = 6_371_000;

export interface GeoPoint {
  lat: number;
  lon: number;
}

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function distanceMeters(a: GeoPoint, b: GeoPoint): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLon = toRadians(b.lon - a.lon);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

/** Округление метров до целых (для хранения/ответов API). */
export function roundMeters(m: number): number {
  return Math.round(m);
}