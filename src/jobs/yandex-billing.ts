/**
 * Клиент Billing API Яндекс.Облака (фаза 5 «Биллинг и квоты»): суммарный
 * баланс аккаунтов организации для ежедневного мониторинга (cron 09:00).
 *
 * Auth: Bearer-токен сервис-аккаунта с ролью billing.viewer
 * (YANDEX_CLOUD_BILLING_TOKEN). Без токена клиент возвращает null —
 * мониторинг пропускается без ошибок.
 *
 * Ответ парсится ЗАЩИТНО (несколько допустимых форматов: список accounts /
 * одиночный объект / MoneyValue {units, nanoUnits}) — живой прогон отложен
 * (токен не задан), парсер покрыт юнит-тестами с фикстурами. Любая
 * неразобранная форма → null (алерт НЕ шлётся: «нет данных» ≠ «баланс 0»).
 *
 * Чистый fetch без зависимостей; fetchImpl инъектируется в юнит-тестах.
 */
import { Logger } from '@nestjs/common';
import { configuration } from '../config/configuration';

const logger = new Logger('yandex-billing');

export const YANDEX_BILLING_API_ENDPOINT = 'https://billing.api.cloud.yandex.net';
export const YANDEX_BILLING_ACCOUNTS_PATH = '/billing/v1/billingAccounts';

export interface BillingClient {
  /** Суммарный баланс всех аккаунтов в рублях; null — недоступен/не разобран. */
  fetchBalanceRub(): Promise<number | null>;
}

/** MoneyValue / число / строка → рубли (защитно: форматы ответа могут отличаться). */
function moneyValueToRub(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>;
    if ('units' in v || 'nanoUnits' in v) {
      const units = Number(v.units ?? 0);
      const nano = Number(v.nanoUnits ?? 0);
      if (Number.isFinite(units) && Number.isFinite(nano)) return units + nano / 1e9;
    }
    // Вложенный баланс: { balance: { units } } — одна степень рекурсии безопасна.
    if ('balance' in v) return moneyValueToRub(v.balance);
  }
  return null;
}

/**
 * Разбор тела ответа Billing API → суммарный баланс (₽) или null, если
 * баланс не найден. Допустимые формы: массив аккаунтов, {billingAccounts:[…]},
 * {accounts:[…]}, одиночный объект с balance/balanceRub.
 */
export function extractBalanceRub(body: unknown): number | null {
  let items: unknown[];
  if (Array.isArray(body)) {
    items = body;
  } else if (body && typeof body === 'object') {
    const obj = body as Record<string, unknown>;
    if (Array.isArray(obj.billingAccounts)) items = obj.billingAccounts;
    else if (Array.isArray(obj.accounts)) items = obj.accounts;
    else items = [obj];
  } else {
    return null;
  }

  let total = 0;
  let found = false;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const rub = moneyValueToRub(obj.balance) ?? moneyValueToRub(obj.balanceRub);
    if (rub !== null) {
      total += rub;
      found = true;
    }
  }
  return found ? total : null;
}

/**
 * HTTP-клиент Billing API. fetchImpl — для юнит-тестов (по умолчанию global fetch).
 * Ошибки сети/HTTP/парсинга логируются warn и возвращают null (алерт не шлётся).
 */
export function createYandexBillingClient(fetchImpl: typeof fetch = fetch): BillingClient {
  return {
    async fetchBalanceRub(): Promise<number | null> {
      const token = configuration().YANDEX_CLOUD_BILLING_TOKEN;
      if (!token) {
        logger.warn('YANDEX_CLOUD_BILLING_TOKEN не задан — мониторинг баланса пропущен');
        return null;
      }
      try {
        const response = await fetchImpl(`${YANDEX_BILLING_API_ENDPOINT}${YANDEX_BILLING_ACCOUNTS_PATH}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) {
          logger.warn(`Billing API: HTTP ${response.status} — баланс недоступен`);
          return null;
        }
        const body = (await response.json()) as unknown;
        const balance = extractBalanceRub(body);
        if (balance === null) {
          logger.warn('Billing API: баланс не найден в ответе — проверка пропущена');
        }
        return balance;
      } catch (err) {
        logger.warn(`Billing API: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    },
  };
}