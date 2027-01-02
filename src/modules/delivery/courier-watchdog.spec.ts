/**
 * Юнит: K2 «Ответственная доставка» — чистое решение watchdog по курьеру
 * (decideCourierGeo). Скан тенанта (scanCourierGeoForTenant) покрыт e2e
 * courier-presence-k2 (требует БД/Redis/outbox).
 * Соединения мокаются по паттерну delivery.service.spec.ts.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../database/connection', () => ({ db: {}, pool: { end: async () => {} } }));
vi.mock('../../database/with-tenant-tx', () => ({ withTenantTx: async () => undefined }));
vi.mock('../../database/redis', () => ({
  redis: { get: async () => null, set: async () => 'OK', del: async () => 1 },
}));

import { decideCourierGeo } from './courier-watchdog';

const FRESHNESS = 60;
const ALERT = 180;

describe('decideCourierGeo (K2 watchdog, норма §5)', () => {
  it('курьер без единой geo-записи (age=null) не оценивается', () => {
    // Готовность без координат разрешена (K1) — ложных авто-выключений не возникает.
    expect(decideCourierGeo({ ageSeconds: null, workReady: true, hasActiveDelivery: false, freshnessSeconds: FRESHNESS, alertSeconds: ALERT })).toEqual({
      markNotReady: false,
      alert: false,
    });
    expect(decideCourierGeo({ ageSeconds: null, workReady: false, hasActiveDelivery: true, freshnessSeconds: FRESHNESS, alertSeconds: ALERT })).toEqual({
      markNotReady: false,
      alert: false,
    });
  });

  it('готовый курьер: молчание строго больше GEO_FRESHNESS → work_ready=false', () => {
    expect(decideCourierGeo({ ageSeconds: 61, workReady: true, hasActiveDelivery: false, freshnessSeconds: FRESHNESS, alertSeconds: ALERT })).toEqual({
      markNotReady: true,
      alert: false,
    });
  });

  it('возраст ровно на пороге готовности → не выключаем (строго больше)', () => {
    expect(decideCourierGeo({ ageSeconds: 60, workReady: true, hasActiveDelivery: false, freshnessSeconds: FRESHNESS, alertSeconds: ALERT }).markNotReady).toBe(false);
  });

  it('не-готовый курьер без заказа → watchdog молчит', () => {
    expect(decideCourierGeo({ ageSeconds: 1000, workReady: false, hasActiveDelivery: false, freshnessSeconds: FRESHNESS, alertSeconds: ALERT })).toEqual({
      markNotReady: false,
      alert: false,
    });
  });

  it('активная доставка: молчание строго больше GEO_ALERT → алерт', () => {
    expect(decideCourierGeo({ ageSeconds: 181, workReady: false, hasActiveDelivery: true, freshnessSeconds: FRESHNESS, alertSeconds: ALERT })).toEqual({
      markNotReady: false,
      alert: true,
    });
  });

  it('возраст ровно на пороге алерта → не алертим (строго больше)', () => {
    expect(decideCourierGeo({ ageSeconds: 180, workReady: false, hasActiveDelivery: true, freshnessSeconds: FRESHNESS, alertSeconds: ALERT }).alert).toBe(false);
  });

  it('готовый курьер с активным заказом и долгим молчанием → и выключение, и алерт', () => {
    expect(decideCourierGeo({ ageSeconds: 300, workReady: true, hasActiveDelivery: true, freshnessSeconds: FRESHNESS, alertSeconds: ALERT })).toEqual({
      markNotReady: true,
      alert: true,
    });
  });
});