/**
 * K2 «Ответственная доставка» (§5 норм): аномальная скорость между двумя
 * последовательными точками geo-presence — флаг антифрода (журнал outbox
 * `courier.speed_anomaly`; админ-фильтр «флаги» и дашборд — K6).
 *
 * Чистая функция: haversine-расстояние / Δt между recordedAt; порог — env
 * SPEED_ANOMALY_KMH. Денежные санкции — вне scope (только флаг/рейтинг/блокировки).
 */
import { distanceMeters } from './haversine';

export interface SpeedAnomalyPoint {
  lat: number;
  lon: number;
  recordedAt: string;
}

export interface SpeedAnomalyInput {
  prev: SpeedAnomalyPoint;
  next: SpeedAnomalyPoint;
  thresholdKmh: number;
}

export interface SpeedAnomalyResult {
  isAnomaly: boolean;
  /** Скорость км/ч (округление до 0.1); null — вычислить нельзя. */
  speedKmh: number | null;
  distanceMeters: number | null;
}

/**
 * Минимальный интервал между точками: presence-троттл 5 с, поэтому пара точек
 * ближе — рассинхрон часов/шум GPS, деление near-zero недобросовестно.
 */
const MIN_INTERVAL_SECONDS = 5;
/** Максимальный осмысленный интервал: точка старше часа — не антифрод-сценарий. */
const MAX_INTERVAL_SECONDS = 3600;

export function detectSpeedAnomaly(input: SpeedAnomalyInput): SpeedAnomalyResult {
  const prevAt = Date.parse(input.prev.recordedAt);
  const nextAt = Date.parse(input.next.recordedAt);
  if (!Number.isFinite(prevAt) || !Number.isFinite(nextAt) || nextAt <= prevAt) {
    return { isAnomaly: false, speedKmh: null, distanceMeters: null };
  }
  const dtSec = (nextAt - prevAt) / 1000;
  if (dtSec < MIN_INTERVAL_SECONDS || dtSec > MAX_INTERVAL_SECONDS) {
    return { isAnomaly: false, speedKmh: null, distanceMeters: null };
  }
  const distance = distanceMeters(input.prev, input.next);
  const speedKmh = (distance / dtSec) * 3.6;
  return {
    isAnomaly: speedKmh > input.thresholdKmh,
    speedKmh: Math.round(speedKmh * 10) / 10,
    distanceMeters: Math.round(distance),
  };
}