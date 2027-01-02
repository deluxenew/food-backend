/**
 * K1 unit: валидация рабочей зоны курьера (clean geo-функции).
 * Без БД/Nest: только сферическая площадь, структура, самопересечения и
 * пересечения с зоной доставки/городом.
 */
import { describe, expect, it } from 'vitest';
import { polygonAreaKm2, validateWorkZone, type WorkZoneJson } from './work-zone';

const OPTS = { maxVertices: 64, maxAreaKm2: 50 } as const;

/** Квадрат [lon0,lat0] → [lon0+d,lat0+d], замкнутый. */
function square(lon0: number, lat0: number, d: number): WorkZoneJson {
  return {
    type: 'Polygon',
    coordinates: [
      [
        [lon0, lat0],
        [lon0 + d, lat0],
        [lon0 + d, lat0 + d],
        [lon0, lat0 + d],
        [lon0, lat0],
      ],
    ],
  };
}

/** Маленькая зона вокруг демо-точки (37.6E, 55.75N), ~2–3 км². */
function moscowSquare(): WorkZoneJson {
  return square(37.59, 55.74, 0.02);
}

describe('polygonAreaKm2', () => {
  it('квадрат 0.01° у экватора ≈ 1.24 км² (сферическая формула)', () => {
    const area = polygonAreaKm2(square(0, 0, 0.01));
    expect(area).toBeGreaterThan(1.1);
    expect(area).toBeLessThan(1.4);
  });

  it('площадь растёт с размером полигона', () => {
    expect(polygonAreaKm2(square(0, 0, 1))).toBeGreaterThan(polygonAreaKm2(square(0, 0, 0.01)) * 1000);
  });
});

describe('validateWorkZone — структура и геометрия', () => {
  it('валидный квадрат проходит', () => {
    const r = validateWorkZone(moscowSquare(), OPTS);
    expect(r.ok).toBe(true);
  });

  it('не-Polygon → ZONE_BAD_STRUCTURE', () => {
    const r = validateWorkZone({ type: 'Point', coordinates: [0, 0] }, OPTS);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('ZONE_BAD_STRUCTURE');
  });

  it('точка с координатами вне диапазона → ZONE_BAD_STRUCTURE', () => {
    const bad: WorkZoneJson = {
      type: 'Polygon',
      coordinates: [
        [
          [200, 0],
          [201, 0],
          [201, 1],
          [200, 1],
          [200, 0],
        ],
      ],
    };
    const r = validateWorkZone(bad, OPTS);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('ZONE_BAD_STRUCTURE');
  });

  it('незамкнутый полигон → ZONE_NOT_CLOSED', () => {
    const unclosed = {
      type: 'Polygon',
      coordinates: [
        [
          [37.59, 55.74],
          [37.61, 55.74],
          [37.61, 55.76],
          [37.59, 55.76],
        ],
      ],
    };
    const r = validateWorkZone(unclosed, OPTS);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('ZONE_NOT_CLOSED');
  });

  it('кольцо из 2 вершин (a-b-a) → ZONE_TOO_FEW_VERTICES', () => {
    const two: WorkZoneJson = {
      type: 'Polygon',
      coordinates: [
        [
          [0, 0],
          [0.01, 0.01],
          [0, 0],
        ],
      ],
    };
    const r = validateWorkZone(two, OPTS);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('ZONE_TOO_FEW_VERTICES');
  });

  it('больше maxVertices → ZONE_TOO_MANY_VERTICES', () => {
    const center: [number, number] = [37.6, 55.75];
    const n = 70;
    const ring: number[][] = [];
    for (let i = 0; i < n; i += 1) {
      const a = (i / n) * Math.PI * 2;
      ring.push([center[0] + Math.cos(a) * 0.01, center[1] + Math.sin(a) * 0.01]);
    }
    ring.push(ring[0]!);
    const poly: WorkZoneJson = { type: 'Polygon', coordinates: [ring] };
    const r = validateWorkZone(poly, { ...OPTS, maxVertices: 64 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('ZONE_TOO_MANY_VERTICES');
  });

  it('совпадающие соседние точки → ZONE_DUPLICATE_POINTS', () => {
    const dup: WorkZoneJson = {
      type: 'Polygon',
      coordinates: [
        [
          [0, 0],
          [0.01, 0],
          [0.01, 0],
          [0.01, 0.01],
          [0, 0.01],
          [0, 0],
        ],
      ],
    };
    const r = validateWorkZone(dup, OPTS);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('ZONE_DUPLICATE_POINTS');
  });

  it('самопересекающийся «бантик» → ZONE_SELF_INTERSECTS', () => {
    const bowtie: WorkZoneJson = {
      type: 'Polygon',
      coordinates: [
        [
          [0, 0],
          [1, 1],
          [1, 0],
          [0, 1],
          [0, 0],
        ],
      ],
    };
    const r = validateWorkZone(bowtie, { ...OPTS, maxAreaKm2: 1e9 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('ZONE_SELF_INTERSECTS');
  });

  it('вырожденный коллинеарный полигон → ZONE_AREA_TOO_SMALL', () => {
    const line: WorkZoneJson = {
      type: 'Polygon',
      coordinates: [
        [
          [0, 0],
          [0.01, 0],
          [0.02, 0],
          [0, 0],
        ],
      ],
    };
    const r = validateWorkZone(line, OPTS);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('ZONE_AREA_TOO_SMALL');
  });

  it('слишком большая площадь → ZONE_AREA_TOO_LARGE', () => {
    const huge = square(0, 0, 20);
    const r = validateWorkZone(huge, OPTS);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe('ZONE_AREA_TOO_LARGE');
      expect(r.issues.join(' ')).toContain('км²');
    }
  });
});

describe('validateWorkZone — пересечение с зоной доставки', () => {
  // Зона доставки — квадрат 0.02° вокруг нуля.
  const delivery: WorkZoneJson = square(-0.01, -0.01, 0.02);

  it('зона внутри зоны доставки проходит', () => {
    const inside = square(0, 0, 0.005);
    const r = validateWorkZone(inside, { ...OPTS, requireDeliveryZone: true, deliveryZone: delivery });
    expect(r.ok).toBe(true);
  });

  it('зона вне зоны доставки → ZONE_NO_DELIVERY_INTERSECTION', () => {
    const outside = square(0.1, 0.1, 0.02);
    const r = validateWorkZone(outside, { ...OPTS, requireDeliveryZone: true, deliveryZone: delivery });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('ZONE_NO_DELIVERY_INTERSECTION');
  });

  it('пересечение по общей границе проходит', () => {
    // Общая вертикальная грань x=0.01 у delivery и зоны справа от неё.
    const sharedEdge: WorkZoneJson = {
      type: 'Polygon',
      coordinates: [
        [
          [0.01, -0.01],
          [0.03, -0.01],
          [0.03, 0.01],
          [0.01, 0.01],
          [0.01, -0.01],
        ],
      ],
    };
    const r = validateWorkZone(sharedEdge, { ...OPTS, requireDeliveryZone: true, deliveryZone: delivery });
    expect(r.ok).toBe(true);
  });

  it('ромб без общих вершин, но с пересечением рёбер проходит', () => {
    // Квадрат delivery: углы (±0.01,±0.01). Ромб r=0.015: его вершины вне
    // квадрата, углы квадрата (L1=0.02) вне ромба — пересекаются только рёбра.
    const diamond: WorkZoneJson = {
      type: 'Polygon',
      coordinates: [
        [
          [0, -0.015],
          [0.015, 0],
          [0, 0.015],
          [-0.015, 0],
          [0, -0.015],
        ],
      ],
    };
    const r = validateWorkZone(diamond, { ...OPTS, requireDeliveryZone: true, deliveryZone: delivery });
    expect(r.ok).toBe(true);
  });

  it('requireDeliveryZone без зоны доставки → ZONE_DELIVERY_ZONE_MISSING', () => {
    const r = validateWorkZone(moscowSquare(), { ...OPTS, requireDeliveryZone: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('ZONE_DELIVERY_ZONE_MISSING');
  });

  it('невалидная зона доставки → ZONE_DELIVERY_ZONE_MISSING', () => {
    const r = validateWorkZone(moscowSquare(), {
      ...OPTS,
      requireDeliveryZone: true,
      deliveryZone: { type: 'Polygon', coordinates: [] },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('ZONE_DELIVERY_ZONE_MISSING');
  });
});

describe('validateWorkZone — город (cityArea)', () => {
  const city: WorkZoneJson = square(-0.05, -0.05, 0.2);

  it('зона внутри города проходит', () => {
    const r = validateWorkZone(square(0, 0, 0.01), { ...OPTS, cityArea: city });
    expect(r.ok).toBe(true);
  });

  it('зона вне города → ZONE_OUTSIDE_CITY', () => {
    const r = validateWorkZone(square(1, 1, 0.01), { ...OPTS, cityArea: city });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('ZONE_OUTSIDE_CITY');
  });

  it('невалидный cityArea игнорируется (зона проходит)', () => {
    const r = validateWorkZone(moscowSquare(), { ...OPTS, cityArea: { type: 'Polygon' } });
    expect(r.ok).toBe(true);
  });
});
