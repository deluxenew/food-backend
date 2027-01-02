/**
 * K2 «Ответственная доставка»: geo-presence курьера (docs/realtime.md §Presence,
 * docs/courier-system.md §5/§7).
 *
 * Presence — отдельная от per-delivery кэша сущность: ключ per-courier
 * `courier:loc:{tenantId}:{courierId}`, TTL 120 с (константа модуля, не env —
 * docs/courier-env.md). Точка НЕ персистентна (приватность; retention §7).
 *
 * Дополнительно:
 *  - `courier:geo_last:{tenantId}:{courierId}` — timestamp последней известной
 *    точки (TTL 24 ч): presence-ключ живёт 120 с, а порог GEO_ALERT_SECONDS
 *    может быть больше — маркер сохраняет истинную длительность молчания;
 *  - `courier:geo_alert:{tenantId}:{courierId}` — NX-маркер дедупликации
 *    алерта «связь потеряна» (один алерт на эпизод молчания; снимается,
 *    когда presence снова свежий).
 */
import { redis } from '../../database/redis';

/** TTL geo-presence — константа модуля (паттерн per-delivery кэша R1.1c). */
export const COURIER_PRESENCE_TTL_SECONDS = 120;

/** TTL маркера «последняя известная точка» — граница эпизода молчания. */
export const COURIER_GEO_LAST_TTL_SECONDS = 86_400;

/** TTL NX-маркера алерта: повторный алерт при непрерывном молчании > 1 ч. */
export const COURIER_GEO_ALERT_MARKER_TTL_SECONDS = 3600;

export interface CourierPresencePoint {
  lat: number;
  lon: number;
  recordedAt: string;
}

export function courierPresenceKey(tenantId: string, courierId: string): string {
  return `courier:loc:${tenantId}:${courierId}`;
}

export async function saveCourierPresence(
  tenantId: string,
  courierId: string,
  point: CourierPresencePoint,
): Promise<void> {
  await redis.set(courierPresenceKey(tenantId, courierId), JSON.stringify(point), 'EX', COURIER_PRESENCE_TTL_SECONDS);
}

export async function readCourierPresence(
  tenantId: string,
  courierId: string,
): Promise<CourierPresencePoint | null> {
  const raw = await redis.get(courierPresenceKey(tenantId, courierId));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as CourierPresencePoint;
    if (
      typeof parsed?.lat !== 'number' ||
      typeof parsed?.lon !== 'number' ||
      typeof parsed?.recordedAt !== 'string'
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** «Последняя известная точка» (ISO): переживает TTL presence-ключа. */
export async function saveCourierGeoLast(tenantId: string, courierId: string, recordedAt: string): Promise<void> {
  await redis.set(`courier:geo_last:${tenantId}:${courierId}`, recordedAt, 'EX', COURIER_GEO_LAST_TTL_SECONDS);
}

export async function readCourierGeoLast(tenantId: string, courierId: string): Promise<string | null> {
  const raw = await redis.get(`courier:geo_last:${tenantId}:${courierId}`);
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

/** NX-маркер алерта: true — маркер новый (алерт fired впервые за эпизод). */
export async function setGeoAlertMarker(tenantId: string, courierId: string): Promise<boolean> {
  const ok = await redis.set(
    `courier:geo_alert:${tenantId}:${courierId}`,
    '1',
    'EX',
    COURIER_GEO_ALERT_MARKER_TTL_SECONDS,
    'NX',
  );
  return ok === 'OK';
}

export async function clearGeoAlertMarker(tenantId: string, courierId: string): Promise<void> {
  await redis.del(`courier:geo_alert:${tenantId}:${courierId}`);
}

/**
 * Возраст geo-записи курьера в секундах: берётся presence-точка, иначе
 * «последняя известная» (presence-ключ мог протухнуть по TTL раньше порога).
 * null — записей нет вообще (курьер никогда не публиковал geo).
 */
export async function courierGeoAgeSeconds(
  tenantId: string,
  courierId: string,
  nowMs: number = Date.now(),
): Promise<number | null> {
  const presence = await readCourierPresence(tenantId, courierId);
  const recordedAt = presence?.recordedAt ?? (await readCourierGeoLast(tenantId, courierId));
  if (!recordedAt) return null;
  const at = Date.parse(recordedAt);
  if (!Number.isFinite(at)) return null;
  return (nowMs - at) / 1000;
}

/** Свежесть presence: запись есть и возраст ≤ порога (GEO_FRESHNESS_SECONDS). */
export function isPresenceFresh(ageSeconds: number | null, freshnessSeconds: number): boolean {
  return ageSeconds !== null && ageSeconds <= freshnessSeconds;
}