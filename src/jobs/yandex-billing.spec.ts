/**
 * Юнит: клиент Billing API Яндекс.Облака (фаза 5) — защитный парсер баланса
 * и fetch-клиент с инъекцией fetchImpl (без сети; конфигурация замокана):
 *  - разбор форматов ответа: список billingAccounts/accounts, одиночный объект,
 *    MoneyValue {units, nanoUnits}, число/строка balance, balanceRub;
 *  - нет balance / мусор → null («нет данных» ≠ «баланс 0»);
 *  - нет токена → null, fetch НЕ дёргается;
 *  - HTTP-ошибка / сеть упала → null (алерт не шлётся);
 *  - запрос: Bearer-токен + путь /billing/v1/billingAccounts.
 */
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  /** Токен, который вернёт configuration() (undefined — токен не задан). */
  billingToken: 'test-token' as string | undefined,
}));

vi.mock('../config/configuration', () => ({
  configuration: () => ({ YANDEX_CLOUD_BILLING_TOKEN: mocks.billingToken }),
}));

import {
  createYandexBillingClient,
  extractBalanceRub,
  YANDEX_BILLING_API_ENDPOINT,
  YANDEX_BILLING_ACCOUNTS_PATH,
} from './yandex-billing';

/** Заглушка fetch: фиксированный ответ (ok/status/json). */
function fakeFetch(result: { ok: boolean; status: number; json: () => Promise<unknown> }): typeof fetch {
  return (async () => result) as unknown as typeof fetch;
}

describe('extractBalanceRub (защитный парсер ответа)', () => {
  it('список billingAccounts с MoneyValue (units строкой)', () => {
    expect(extractBalanceRub({ billingAccounts: [{ id: 'a1', balance: { units: '1200', nanoUnits: '0' } }] })).toBe(1200);
  });

  it('голый массив аккаунтов: числовой balance + MoneyValue суммируются', () => {
    expect(extractBalanceRub([{ balance: 500 }, { balance: { units: 25, nanoUnits: 0 } }])).toBe(525);
  });

  it('одиночный объект с balance (MoneyValue, nanoUnits → дробная часть)', () => {
    expect(extractBalanceRub({ balance: { units: 7, nanoUnits: 500000000 } })).toBe(7.5);
  });

  it('nanoUnits < 1 ₽ → дробный итог', () => {
    expect(extractBalanceRub([{ balance: { units: '0', nanoUnits: '300000000' } }])).toBe(0.3);
  });

  it('balance строкой → число', () => {
    expect(extractBalanceRub({ balance: '640.5' })).toBe(640.5);
  });

  it('balanceRub — альтернативное имя поля', () => {
    expect(extractBalanceRub({ billingAccounts: [{ balanceRub: 100 }] })).toBe(100);
  });

  it('нет balance / мусор → null (алерт не шлётся)', () => {
    expect(extractBalanceRub({ billingAccounts: [{ id: 'a1' }] })).toBeNull();
    expect(extractBalanceRub(null)).toBeNull();
    expect(extractBalanceRub('garbage')).toBeNull();
    expect(extractBalanceRub([])).toBeNull();
    expect(extractBalanceRub({ balance: '' })).toBeNull();
  });
});

describe('createYandexBillingClient (fetch-клиент)', () => {
  it('нет токена → null, fetch НЕ вызывается', async () => {
    mocks.billingToken = undefined;
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const client = createYandexBillingClient(fetchImpl);
    expect(await client.fetchBalanceRub()).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('запрос: Bearer-токен и путь /billing/v1/billingAccounts', async () => {
    mocks.billingToken = 'tok';
    const fetchImpl = vi.fn(async (_input: string, _init?: RequestInit) => ({ ok: true, status: 200, json: async () => ({ billingAccounts: [] }) }));
    await createYandexBillingClient(fetchImpl as unknown as typeof fetch).fetchBalanceRub();
    const call = fetchImpl.mock.calls[0];
    expect(call?.[0]).toBe(`${YANDEX_BILLING_API_ENDPOINT}${YANDEX_BILLING_ACCOUNTS_PATH}`);
    expect(call?.[1]?.headers).toMatchObject({ Authorization: 'Bearer tok' });
  });

  it('HTTP не-2xx → null', async () => {
    mocks.billingToken = 'tok';
    const client = createYandexBillingClient(fakeFetch({ ok: false, status: 403, json: async () => ({}) }));
    expect(await client.fetchBalanceRub()).toBeNull();
  });

  it('успех → суммарный баланс в рублях', async () => {
    mocks.billingToken = 'tok';
    const client = createYandexBillingClient(
      fakeFetch({ ok: true, status: 200, json: async () => ({ billingAccounts: [{ balance: { units: '640', nanoUnits: '0' } }] }) }),
    );
    expect(await client.fetchBalanceRub()).toBe(640);
  });

  it('сеть упала → null (без throw — retry джобы не нужен)', async () => {
    mocks.billingToken = 'tok';
    const client = createYandexBillingClient(
      (async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch,
    );
    expect(await client.fetchBalanceRub()).toBeNull();
  });
});