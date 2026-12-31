import { describe, expect, it } from 'vitest';
import { normalizePhotonFeature } from './geo-normalize';

describe('normalizePhotonFeature', () => {
  it('собирает адрес из улицы, дома и города', () => {
    const s = normalizePhotonFeature({
      geometry: { coordinates: [37.6173, 55.7558] },
      properties: { street: 'Тверская', housenumber: '1', city: 'Москва', country: 'Россия' },
    });
    expect(s).toEqual({ label: 'Тверская, 1, Москва, Россия', lat: 55.7558, lon: 37.6173 });
  });

  it('использует name как первую часть, если оно отличается от улицы', () => {
    const s = normalizePhotonFeature({
      geometry: { coordinates: [30.0, 59.0] },
      properties: { name: 'Шаурма №1', street: 'Ленина', housenumber: '10', city: 'Кострома' },
    });
    expect(s?.label.startsWith('Шаурма №1, Ленина, 10')).toBe(true);
  });

  it('отбрасывает фичу без координат', () => {
    expect(normalizePhotonFeature({ properties: {} })).toBeNull();
  });
});
