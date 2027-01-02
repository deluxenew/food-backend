/**
 * Юнит: K2 — geo-presence кэш курьера (ключи, возраст, freshness, NX-маркер
 * алерта). Redis заменён in-memory fake'ом (без внешней инфраструктуры).
 */
import { describe, expect, it, vi } from 'vitest';

const { store } = vi.hoisted(() => ({ store: new Map<string, string>() }));

vi.mock('../../database/redis', () => ({
  redis: {
    set: async (key: string, value: string, ...opts: unknown[]) => {
      // NX-семантика: не перезаписывать существующий ключ.
      if (opts.includes('NX') && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    },
    get: async (key: string) => store.get(key) ?? null,
    del: async (key: string) => (store.delete(key) ? 1 : 0),
  },
}));

import {
  clearGeoAlertMarker,
  courierGeoAgeSeconds,
  courierPresenceKey,
  isPresenceFresh,
  readCourierGeoLast,
  readCourierPresence,
  saveCourierGeoLast,
  saveCourierPresence,
  setGeoAlertMarker,
} from './courier-presence-cache';

function agoIso(seconds: number): string {
  return new Date(Date.now() - seconds * 1000).toISOString();
}

describe('courier-presence-cache (K2)', () => {
  it('ключ presence — per-courier формат courier:loc:{tenantId}:{courierId}', () => {
    expect(courierPresenceKey('t1', 'c1')).toBe('courier:loc:t1:c1');
  });

  it('round-trip точки presence; возраст считается по recordedAt', async () => {
    const at = agoIso(30); // фиксированный таймстамп (Date.now() между вызовами бежит)
    await saveCourierPresence('t1', 'c1', { lat: 55.75, lon: 37.6, recordedAt: at });
    const point = await readCourierPresence('t1', 'c1');
    expect(point).toEqual({ lat: 55.75, lon: 37.6, recordedAt: at });
    const age = await courierGeoAgeSeconds('t1', 'c1');
    expect(age).not.toBeNull();
    expect(age!).toBeGreaterThan(28);
    expect(age!).toBeLessThan(32);
  });

  it('presence протух (key удалён) → возраст по «последней известной точке»', async () => {
    store.delete(courierPresenceKey('t1', 'c1'));
    const at = agoIso(300);
    await saveCourierGeoLast('t1', 'c1', at);
    expect(await readCourierPresence('t1', 'c1')).toBeNull();
    expect(await readCourierGeoLast('t1', 'c1')).toBe(at);
    const age = await courierGeoAgeSeconds('t1', 'c1');
    expect(age!).toBeGreaterThan(298);
    expect(age!).toBeLessThan(302);
  });

  it('записей нет вообще → age=null (курьер никогда не публиковал geo)', async () => {
    expect(await courierGeoAgeSeconds('t2', 'c2')).toBeNull();
  });

  it('битый JSON / recordedAt → не падаем', async () => {
    store.set(courierPresenceKey('t3', 'c3'), 'не-json');
    expect(await readCourierPresence('t3', 'c3')).toBeNull();
    expect(await courierGeoAgeSeconds('t3', 'c3')).toBeNull();
    // Структурно валидный JSON с битой датой: точка возвращается, возраст null.
    store.set(courierPresenceKey('t4', 'c4'), JSON.stringify({ lat: 55.75, lon: 37.6, recordedAt: 'мусор' }));
    expect(await readCourierPresence('t4', 'c4')).not.toBeNull();
    expect(await courierGeoAgeSeconds('t4', 'c4')).toBeNull();
  });

  it('isPresenceFresh: null → false; границы ≤ порога', () => {
    expect(isPresenceFresh(null, 60)).toBe(false);
    expect(isPresenceFresh(0, 60)).toBe(true);
    expect(isPresenceFresh(60, 60)).toBe(true); // ровно на пороге — свежий
    expect(isPresenceFresh(60.1, 60)).toBe(false);
  });

  it('NX-маркер алерта: первый set=true, повтор=false; после clear снова true', async () => {
    expect(await setGeoAlertMarker('t1', 'c1')).toBe(true);
    expect(await setGeoAlertMarker('t1', 'c1')).toBe(false); // дедупликация эпизода
    await clearGeoAlertMarker('t1', 'c1');
    expect(await setGeoAlertMarker('t1', 'c1')).toBe(true); // новый эпизод молчания
  });
});