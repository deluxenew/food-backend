/**
 * Юнит: K2 — детект аномальной скорости между точками presence (антифрод §5).
 * Границы: интервал < 5 с / > 1 ч и битые даты → не антифрод; порог км/ч.
 */
import { describe, expect, it } from 'vitest';

import { detectSpeedAnomaly } from './speed-anomaly';

const BASE = '2026-12-01T12:00:00.000Z';
function at(offsetSec: number): string {
  return new Date(Date.parse(BASE) + offsetSec * 1000).toISOString();
}

describe('detectSpeedAnomaly (K2 антифрод)', () => {
  it('телепорт 10 км за 10 с → аномалия (~3600 км/ч > 150)', () => {
    const result = detectSpeedAnomaly({
      prev: { lat: 55.75, lon: 37.55, recordedAt: at(0) },
      next: { lat: 55.75, lon: 37.65, recordedAt: at(10) },
      thresholdKmh: 150,
    });
    expect(result.isAnomaly).toBe(true);
    expect(result.speedKmh).toBeGreaterThan(150);
    expect(result.distanceMeters).toBeGreaterThan(5000);
  });

  it('пешая скорость (300 м за 60 с ≈ 18 км/ч) → не аномалия', () => {
    const result = detectSpeedAnomaly({
      prev: { lat: 55.75, lon: 37.55, recordedAt: at(0) },
      next: { lat: 55.7527, lon: 37.55, recordedAt: at(60) },
      thresholdKmh: 150,
    });
    expect(result.isAnomaly).toBe(false);
    expect(result.speedKmh).not.toBeNull();
    expect(result.speedKmh!).toBeLessThan(50);
  });

  it('интервал < 5 с (троттл-пара/шум) → не вычисляем', () => {
    const result = detectSpeedAnomaly({
      prev: { lat: 55.75, lon: 37.55, recordedAt: at(0) },
      next: { lat: 55.76, lon: 37.56, recordedAt: at(3) },
      thresholdKmh: 150,
    });
    expect(result).toEqual({ isAnomaly: false, speedKmh: null, distanceMeters: null });
  });

  it('интервал > 1 ч → старая точка, не антифрод', () => {
    const result = detectSpeedAnomaly({
      prev: { lat: 55.75, lon: 37.55, recordedAt: at(0) },
      next: { lat: 55.85, lon: 37.65, recordedAt: at(7200) },
      thresholdKmh: 150,
    });
    expect(result).toEqual({ isAnomaly: false, speedKmh: null, distanceMeters: null });
  });

  it('next не позже prev / битая дата → не аномалия', () => {
    expect(
      detectSpeedAnomaly({
        prev: { lat: 55.75, lon: 37.55, recordedAt: at(10) },
        next: { lat: 55.75, lon: 37.55, recordedAt: at(0) },
        thresholdKmh: 150,
      }).isAnomaly,
    ).toBe(false);
    expect(
      detectSpeedAnomaly({
        prev: { lat: 55.75, lon: 37.55, recordedAt: 'мусор' },
        next: { lat: 55.75, lon: 37.55, recordedAt: at(30) },
        thresholdKmh: 150,
      }).isAnomaly,
    ).toBe(false);
  });

  it('скорость ниже порога (150 км/ч ≈ 416.7 м за 10 с) → не аномалия (строго больше)', () => {
    // 0.00374° широты ≈ 415.9 м за 10 с ≈ 149.7 км/ч < 150 (запас от границы).
    const result = detectSpeedAnomaly({
      prev: { lat: 55.75, lon: 37.55, recordedAt: at(0) },
      next: { lat: 55.75374, lon: 37.55, recordedAt: at(10) },
      thresholdKmh: 150,
    });
    expect(result.isAnomaly).toBe(false);
    expect(result.speedKmh!).toBeGreaterThanOrEqual(140);
    expect(result.speedKmh!).toBeLessThanOrEqual(150);
  });
});