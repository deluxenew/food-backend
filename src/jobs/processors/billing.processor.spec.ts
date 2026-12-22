/**
 * Юнит: billing-monitor processor (фаза 5 «Биллинг и квоты») — processBillingCheck
 * как чистая функция (deps инъектируются, без Redis/BullMQ/сети; очереди и
 * конфигурация замоканы на этапе импорта):
 *  - баланс < 500 ₽ → платформенный алерт (текст содержит баланс и порог);
 *  - баланс = порог → алерта нет (строго <);
 *  - баланс ≥ порога → алерта нет;
 *  - баланс недоступен (null) → без алерта и без ошибки (ложный алерт о нуле недопустим).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  /** Баланс, который вернёт fetchBalanceRub (null — недоступен). */
  balance: null as number | null,
  /** Тексты, переданные в sendAlert. */
  alerts: [] as string[],
}));

// queues.ts строит BullMQ-объекты на импорте (нужен Redis) — замокываем модуль.
vi.mock('../queues', () => ({
  BILLING_MONITOR_QUEUE: 'billing-monitor',
  billingMonitorQueue: { add: vi.fn(), close: vi.fn() },
}));

// configuration() нужен только фабрике воркера (REDIS_URL) — герметичный мок.
vi.mock('../../config/configuration', () => ({
  configuration: () => ({ REDIS_URL: 'redis://localhost:6379' }),
}));

import { processBillingCheck, BILLING_ALERT_THRESHOLD_RUB } from './billing.processor';

function makeDeps() {
  return {
    fetchBalanceRub: async () => mocks.balance,
    sendAlert: async (text: string) => {
      mocks.alerts.push(text);
    },
  };
}

describe('processBillingCheck (фаза 5)', () => {
  beforeEach(() => {
    mocks.balance = null;
    mocks.alerts.length = 0;
  });

  it(`баланс ниже порога ${BILLING_ALERT_THRESHOLD_RUB} ₽ → платформенный алерт с балансом и порогом`, async () => {
    mocks.balance = 120;
    await processBillingCheck(makeDeps());
    expect(mocks.alerts).toHaveLength(1);
    expect(mocks.alerts[0]).toMatch(/120/);
    expect(mocks.alerts[0]).toMatch(new RegExp(String(BILLING_ALERT_THRESHOLD_RUB)));
    expect(mocks.alerts[0]).toMatch(/Яндекс\.Облака/);
  });

  it(`баланс ровно ${BILLING_ALERT_THRESHOLD_RUB} ₽ → алерта нет (порог строгий: только < )`, async () => {
    mocks.balance = BILLING_ALERT_THRESHOLD_RUB;
    await processBillingCheck(makeDeps());
    expect(mocks.alerts).toHaveLength(0);
  });

  it('баланс выше порога → алерта нет', async () => {
    mocks.balance = 1500;
    await processBillingCheck(makeDeps());
    expect(mocks.alerts).toHaveLength(0);
  });

  it('баланс недоступен (null) → без алерта, без ошибки (retry не нужен)', async () => {
    mocks.balance = null;
    await processBillingCheck(makeDeps());
    expect(mocks.alerts).toHaveLength(0);
  });

  it('дробный баланс форматируется в тексте как целые рубли', async () => {
    mocks.balance = 12.7;
    await processBillingCheck(makeDeps());
    expect(mocks.alerts[0]).toMatch(/13 ₽/);
  });
});