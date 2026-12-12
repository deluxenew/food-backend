import { describe, expect, it } from 'vitest';
import { distanceMeters, roundMeters } from './haversine';
import { isInsideDeliveryZone } from './zone';

describe('haversine', () => {
  it('нулевое расстояние для одной точки', () => {
    const point = { lat: 55.75, lon: 37.62 };
    expect(distanceMeters(point, point)).toBe(0);
  });

  it('известное расстояние: Москва — СПб ≈ 632 км', () => {
    const msK = { lat: 55.75, lon: 37.62 };
    const spb = { lat: 59.94, lon: 30.31 };
    const meters = distanceMeters(msK, spb);
    expect(meters).toBeGreaterThan(620_000);
    expect(meters).toBeLessThan(645_000);
  });

  it('1 градус широты ≈ 111 км', () => {
    const a = { lat: 55.0, lon: 37.0 };
    const b = { lat: 56.0, lon: 37.0 };
    const meters = distanceMeters(a, b);
    expect(meters).toBeGreaterThan(110_000);
    expect(meters).toBeLessThan(112_000);
  });

  it('roundMeters округляет до целых', () => {
    expect(roundMeters(1234.56)).toBe(1235);
    expect(roundMeters(1234.4)).toBe(1234);
  });
});

describe('isInsideDeliveryZone', () => {
  const zone = {
    type: 'Polygon',
    coordinates: [
      [
        [37.5, 55.7],
        [37.62, 55.7],
        [37.62, 55.78],
        [37.5, 55.78],
        [37.5, 55.7],
      ],
    ],
  };

  it('точка внутри зоны', () => {
    expect(isInsideDeliveryZone({ lat: 55.75, lon: 37.55 }, zone)).toBe(true);
  });

  it('точка снаружи зоны', () => {
    expect(isInsideDeliveryZone({ lat: 55.9, lon: 37.55 }, zone)).toBe(false);
    expect(isInsideDeliveryZone({ lat: 55.75, lon: 37.7 }, zone)).toBe(false);
  });

  it('некорректная зона → false', () => {
    expect(isInsideDeliveryZone({ lat: 55.75, lon: 37.55 }, null)).toBe(false);
    expect(isInsideDeliveryZone({ lat: 55.75, lon: 37.55 }, undefined)).toBe(false);
    expect(isInsideDeliveryZone({ lat: 55.75, lon: 37.55 }, 'garbage')).toBe(false);
    expect(isInsideDeliveryZone({ lat: 55.75, lon: 37.55 }, { type: 'Point', coordinates: [] })).toBe(false);
    expect(isInsideDeliveryZone({ lat: 55.75, lon: 37.55 }, { type: 'Polygon' })).toBe(false);
  });
});