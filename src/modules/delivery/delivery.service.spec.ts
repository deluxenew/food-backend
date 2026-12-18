/**
 * Юнит: R1.1a — чистые функции заработка курьера (агрегат и период).
 * Сама работа с БД покрыта e2e courier-delivery.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../database/connection', () => ({ db: {}, pool: { end: async () => {} } }));
vi.mock('../../database/with-tenant-tx', () => ({ withTenantTx: async () => undefined }));

import { aggregateEarnings, earningsPeriod } from './delivery.service';
import { courierEarningsQuerySchema } from './dto/delivery.dto';

describe('aggregateEarnings (R1.1a)', () => {
  it('пустой список → нули строкой', () => {
    expect(aggregateEarnings([], { from: '2026-12-01', to: '2026-12-31' })).toEqual({
      deliveriesCount: 0,
      totalTariff: '0.00',
      totalTips: '0.00',
      total: '0.00',
      period: { from: '2026-12-01', to: '2026-12-31' },
    });
  });

  it('сумма тарифов в копейках → строки; total = tariff + tips(0)', () => {
    const res = aggregateEarnings([20000, 15050, 9950], { from: '2026-12-01', to: '2026-12-31' });
    expect(res.deliveriesCount).toBe(3);
    expect(res.totalTariff).toBe('450.00');
    expect(res.totalTips).toBe('0.00');
    expect(res.total).toBe('450.00');
  });
});

describe('earningsPeriod (R1.1a)', () => {
  const now = new Date('2026-12-18T10:00:00Z');

  it('без from/to — последние 30 дней включительно (UTC)', () => {
    const p = earningsPeriod(undefined, undefined, now);
    expect(p.to).toBe('2026-12-18');
    expect(p.from).toBe('2026-11-19');
    expect(p.start.toISOString()).toBe('2026-11-19T00:00:00.000Z');
    expect(p.endExclusive.toISOString()).toBe('2026-12-19T00:00:00.000Z');
  });

  it('явные from/to используются как есть', () => {
    const p = earningsPeriod('2026-12-01', '2026-12-31', now);
    expect(p).toMatchObject({ from: '2026-12-01', to: '2026-12-31' });
  });

  it('from > to → VALIDATION_ERROR', () => {
    expect(() => earningsPeriod('2026-12-31', '2026-12-01', now)).toThrowError(/from не может быть позже to/);
  });
});

describe('courierEarningsQuerySchema (R1.1a)', () => {
  it('ISO-даты проходят, мусор и from>to — нет', () => {
    expect(courierEarningsQuerySchema.safeParse({ from: '2026-12-01', to: '2026-12-31' }).success).toBe(true);
    expect(courierEarningsQuerySchema.safeParse({}).success).toBe(true);
    expect(courierEarningsQuerySchema.safeParse({ from: '01.12.2026' }).success).toBe(false);
    expect(courierEarningsQuerySchema.safeParse({ from: '2026-12-31', to: '2026-12-01' }).success).toBe(false);
  });
});
