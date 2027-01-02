/**
 * K1: чистая валидация рабочей зоны курьера (GeoJSON Polygon).
 *
 * Правила волны K1 (docs/courier-system.md §3, спецификация §6 K1):
 *  - только Polygon, внешнее кольцо coordinates[0] (дырки игнорируем);
 *  - кольцо замкнуто (первая ≈ последняя, eps 1e-9 градуса);
 *  - число вершин (без повторяющейся замыкающей точки) — 3..maxVertices;
 *  - никаких совпадающих соседних точек и самопересечений несмежных рёбер;
 *  - сферическая площадь внешнего кольца: 0 < area ≤ maxAreaKm²;
 *  - зона должна пересекаться с зоной доставки тенанта (обязательно) и с
 *    городом (если city_area задан и структурно валиден).
 *
 * Функция без побочных эффектов и зависимостей от Nest/БД — покрыта unit.
 */
import { isInsideDeliveryZone, type DeliveryZoneJson } from './zone';

/** Рабочая зона курьера имеет тот же GeoJSON-формат, что и зона доставки. */
export type WorkZoneJson = DeliveryZoneJson;

export type WorkZoneErrorCode =
  | 'ZONE_BAD_STRUCTURE'
  | 'ZONE_NOT_CLOSED'
  | 'ZONE_TOO_FEW_VERTICES'
  | 'ZONE_TOO_MANY_VERTICES'
  | 'ZONE_DUPLICATE_POINTS'
  | 'ZONE_SELF_INTERSECTS'
  | 'ZONE_AREA_TOO_SMALL'
  | 'ZONE_AREA_TOO_LARGE'
  | 'ZONE_NO_DELIVERY_INTERSECTION'
  | 'ZONE_DELIVERY_ZONE_MISSING'
  | 'ZONE_OUTSIDE_CITY';

export interface ValidateWorkZoneOptions {
  /** Максимум уникальных вершин (env ZONE_MAX_VERTICES). */
  maxVertices: number;
  /** Максимальная площадь в км² (env ZONE_MAX_AREA_KM2). */
  maxAreaKm2: number;
  /** Зона доставки тенанта (tenant_settings.delivery_zone, unknown из jsonb). */
  deliveryZone?: unknown;
  /** Полигон города (tenant_settings.city_area, опционален). */
  cityArea?: unknown;
  /** Требовать пересечение с зоной доставки (для PUT /courier/zone — true). */
  requireDeliveryZone?: boolean;
}

export type ValidateWorkZoneResult = { ok: true } | { ok: false; code: WorkZoneErrorCode; issues: string[] };

type Pt = [number, number];

/** Допуск совпадения точек замыкания в градусах (~0.1 мм на экваторе). */
const CLOSURE_EPS = 1e-9;
/** Машинный допуск для ориентации отрезков (градусы²). */
const ORIENT_EPS = 1e-12;
const EARTH_RADIUS_KM = 6371.0088;
const DEG_TO_RAD = Math.PI / 180;

function fail(code: WorkZoneErrorCode, ...issues: string[]): ValidateWorkZoneResult {
  return { ok: false, code, issues };
}

function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** Точка [lon, lat] с числами в допустимых геодиапазонах. */
function isPosition(v: unknown): v is number[] {
  return (
    Array.isArray(v) &&
    v.length >= 2 &&
    isNum(v[0]) &&
    isNum(v[1]) &&
    v[0] >= -180 &&
    v[0] <= 180 &&
    v[1] >= -90 &&
    v[1] <= 90
  );
}

function samePoint(a: number[], b: number[]): boolean {
  return Math.abs(a[0] - b[0]) <= CLOSURE_EPS && Math.abs(a[1] - b[1]) <= CLOSURE_EPS;
}

/**
 * Структурный разбор Polygon: возвращает внешнее кольцо как массив [lon,lat]
 * либо null, если форма невалидна. Дырки (coordinates[1..]) намеренно не
 * проверяются — для K1 важна только внешняя граница.
 */
function parseOuterRing(polygon: unknown): number[][] | null {
  if (!polygon || typeof polygon !== 'object') return null;
  const p = polygon as Partial<WorkZoneJson>;
  if (p.type !== 'Polygon' || !Array.isArray(p.coordinates) || p.coordinates.length === 0) return null;
  const ring = p.coordinates[0];
  if (!Array.isArray(ring) || ring.length === 0) return null;
  for (const pos of ring) {
    if (!isPosition(pos)) return null;
  }
  return ring as number[][];
}

/**
 * Полная структурная валидность внешнего полигона (для зон тенанта/города):
 * Polygon, валидные позиции, замкнутое кольцо от 4 позиций (≥3 вершин).
 */
function parseUsablePolygon(value: unknown): WorkZoneJson | null {
  const ring = parseOuterRing(value);
  if (!ring || ring.length < 4) return null;
  if (!samePoint(ring[0]!, ring[ring.length - 1]!)) return null;
  return value as WorkZoneJson;
}

/**
 * Площадь полигона на сфере по формуле сферического избытка через линейный
 * интеграл по внешнему кольцу (радиус R=6371.0088 км). Кольцо ожидается
 * замкнутым; лишняя замыкающая точка не влияет на сумму.
 *
 * Контроль: малый прямоугольник Δλ×Δφ у экватора даёт R²·Δλ·Δφ км².
 */
export function polygonAreaKm2(polygon: WorkZoneJson): number {
  const ring = polygon?.coordinates?.[0];
  if (!Array.isArray(ring) || ring.length < 4) return 0;
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i += 1) {
    const lon1 = ring[i]![0]! * DEG_TO_RAD;
    const lat1 = ring[i]![1]! * DEG_TO_RAD;
    const lon2 = ring[i + 1]![0]! * DEG_TO_RAD;
    const lat2 = ring[i + 1]![1]! * DEG_TO_RAD;
    const dLon = lon2 - lon1;
    sum += dLon * (2 + Math.sin(lat1) + Math.sin(lat2));
  }
  return (Math.abs(sum) / 2) * EARTH_RADIUS_KM * EARTH_RADIUS_KM;
}

type Ori = -1 | 0 | 1;

function orientation(a: Pt, b: Pt, c: Pt): Ori {
  const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  if (Math.abs(cross) <= ORIENT_EPS) return 0;
  return cross > 0 ? 1 : -1;
}

function onSegment(a: Pt, b: Pt, p: Pt): boolean {
  return (
    p[0] <= Math.max(a[0], b[0]) &&
    p[0] >= Math.min(a[0], b[0]) &&
    p[1] <= Math.max(a[1], b[1]) &&
    p[1] >= Math.min(a[1], b[1])
  );
}

/**
 * Пересечение отрезков (включая касание и коллинеарное наложение).
 * Используется и для самопересечений, и для пересечения границ полигонов.
 */
export function segmentsIntersect(p1: Pt, p2: Pt, p3: Pt, p4: Pt): boolean {
  const o1 = orientation(p1, p2, p3);
  const o2 = orientation(p1, p2, p4);
  const o3 = orientation(p3, p4, p1);
  const o4 = orientation(p3, p4, p2);

  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(p1, p2, p3)) return true;
  if (o2 === 0 && onSegment(p1, p2, p4)) return true;
  if (o3 === 0 && onSegment(p3, p4, p1)) return true;
  if (o4 === 0 && onSegment(p3, p4, p2)) return true;
  return false;
}

/** Вершины внешнего кольца без повторяющейся замыкающей точки. */
function verticesOf(poly: WorkZoneJson): Pt[] {
  const ring = poly.coordinates[0] as number[][];
  const first = ring[0]!;
  const last = ring[ring.length - 1]!;
  const closed = samePoint(first, last);
  const body = closed ? ring.slice(0, -1) : ring;
  return body.map((p) => [p[0]!, p[1]!] as Pt);
}

/** Все рёбра полигона как пары вершин (замыкающее ребро включается). */
function edgesOf(vertices: Pt[]): Array<[Pt, Pt]> {
  const edges: Array<[Pt, Pt]> = [];
  for (let i = 0; i < vertices.length; i += 1) {
    edges.push([vertices[i]!, vertices[(i + 1) % vertices.length]!]);
  }
  return edges;
}

/**
 * Пересекаются ли два полигона: любая вершина одного внутри другого
 * (turfs point-in-polygon учитывает границу) ИЛИ пересекаются их границы.
 * Полное вложение покрывается проверкой вершин.
 */
function polygonsIntersect(a: WorkZoneJson, b: WorkZoneJson): boolean {
  const va = verticesOf(a);
  const vb = verticesOf(b);

  for (const [lon, lat] of va) {
    if (isInsideDeliveryZone({ lat, lon }, b)) return true;
  }
  for (const [lon, lat] of vb) {
    if (isInsideDeliveryZone({ lat, lon }, a)) return true;
  }

  const ea = edgesOf(va);
  const eb = edgesOf(vb);
  for (const [a1, a2] of ea) {
    for (const [b1, b2] of eb) {
      if (segmentsIntersect(a1, a2, b1, b2)) return true;
    }
  }
  return false;
}

/**
 * Полная проверка рабочей зоны. Последовательность кодов:
 * структура → замкнутость → число вершин → дубли → самопересечения →
 * площадь → пересечение с зоной доставки → город.
 */
export function validateWorkZone(polygon: unknown, opts: ValidateWorkZoneOptions): ValidateWorkZoneResult {
  const ring = parseOuterRing(polygon);
  if (!ring) {
    return fail('ZONE_BAD_STRUCTURE', 'Ожидается GeoJSON Polygon с кольцом coordinates[0] из точек [lon, lat] в допустимых диапазонах.');
  }

  if (ring.length < 2 || !samePoint(ring[0]!, ring[ring.length - 1]!)) {
    return fail('ZONE_NOT_CLOSED', 'Кольцо полигона должно быть замкнуто: первая и последняя точки совпадают.');
  }

  const vertices = ring.slice(0, -1);

  if (vertices.length < 3) {
    return fail('ZONE_TOO_FEW_VERTICES', `Нужно минимум 3 уникальные вершины, получено: ${vertices.length}.`);
  }
  if (vertices.length > opts.maxVertices) {
    return fail(
      'ZONE_TOO_MANY_VERTICES',
      `Слишком много вершин: ${vertices.length}, максимум ${opts.maxVertices}.`,
    );
  }

  // Совпадающие соседние точки (включая замыкающее ребро последняя→первая).
  for (let i = 0; i < ring.length - 1; i += 1) {
    if (ring[i]![0] === ring[i + 1]![0] && ring[i]![1] === ring[i + 1]![1]) {
      return fail('ZONE_DUPLICATE_POINTS', `Соседние точки ${i} и ${i + 1} совпадают — удалите дубликат.`);
    }
  }

  // Самопересечения несмежных рёбер. Смежные рёбра имеют общую вершину —
  // их касание легитимно; все прочие пары не должны пересекаться.
  const pts = vertices.map((p) => [p[0]!, p[1]!] as Pt);
  const n = pts.length;
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      // Смежные рёбра: (i, i+1) и (j, j+1). Пропускаем пары с общей вершиной.
      const adjacent = j === i + 1 || (i === 0 && j === n - 1);
      if (adjacent) continue;
      const a1 = pts[i]!;
      const a2 = pts[(i + 1) % n]!;
      const b1 = pts[j]!;
      const b2 = pts[(j + 1) % n]!;
      if (segmentsIntersect(a1, a2, b1, b2)) {
        return fail(
          'ZONE_SELF_INTERSECTS',
          `Граница зоны самопересекается: рёбра ${i}→${(i + 1) % n} и ${j}→${(j + 1) % n}.`,
        );
      }
    }
  }

  const areaKm2 = polygonAreaKm2(polygon as WorkZoneJson);
  if (!(areaKm2 > 0)) {
    return fail('ZONE_AREA_TOO_SMALL', 'Площадь зоны должна быть положительной: проверьте, что точки не лежат на одной линии.');
  }
  if (areaKm2 > opts.maxAreaKm2) {
    return fail(
      'ZONE_AREA_TOO_LARGE',
      `Площадь зоны ${areaKm2.toFixed(2)} км² превышает максимум ${opts.maxAreaKm2} км².`,
    );
  }

  const zone = polygon as WorkZoneJson;

  if (opts.requireDeliveryZone) {
    const delivery = parseUsablePolygon(opts.deliveryZone);
    if (!delivery) {
      return fail(
        'ZONE_DELIVERY_ZONE_MISSING',
        'Зона доставки точки не задана или повреждена: обратитесь к владельцу точки.',
      );
    }
    if (!polygonsIntersect(zone, delivery)) {
      return fail(
        'ZONE_NO_DELIVERY_INTERSECTION',
        'Рабочая зона должна пересекаться с зоной доставки точки.',
      );
    }
  }

  if (opts.cityArea !== undefined && opts.cityArea !== null) {
    const city = parseUsablePolygon(opts.cityArea);
    // Невалидный city_area намеренно игнорируем (не ломаем сохранение зоны
    // из-за повреждённых настроек города); валидный — ограничиваем.
    if (city && !polygonsIntersect(zone, city)) {
      return fail('ZONE_OUTSIDE_CITY', 'Рабочая зона выходит за пределы города/зоны работы точки.');
    }
  }

  return { ok: true };
}
