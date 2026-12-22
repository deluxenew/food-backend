import { Logger } from '@nestjs/common';
import { Worker } from 'bullmq';
import { configuration } from '../../config/configuration';
import { BILLING_MONITOR_QUEUE } from '../queues';

const logger = new Logger('billing-monitor-worker');

/** Порог баланса (₽): строго ниже — платформенный алерт (владельцам SUPER_ADMIN). */
export const BILLING_ALERT_THRESHOLD_RUB = 500;

export interface BillingMonitorDeps {
  /** Суммарный баланс аккаунтов Яндекс.Облака (₽); null — недоступен/не разобран. */
  fetchBalanceRub(): Promise<number | null>;
  /** Отправить платформенный алерт (telegram, привязанные SUPER_ADMIN). */
  sendAlert(text: string): Promise<unknown>;
}

/**
 * Проверка баланса облачного биллинга (repeat-джоба 09:00 ежедневно):
 *  - баланс < 500 ₽ → telegram-алерт платформе (и warn в лог);
 *  - баланс ≥ порога → только debug-лог;
 *  - баланс недоступен (null) → warn, БЕЗ алерта и БЕЗ ошибки (retry не нужен:
 *    «нет данных» ≠ «баланс 0», ложный алерт о нуле недопустим).
 * Чистая функция (deps инъектируются) — юнит-тесты без Redis/BullMQ/сети.
 */
export async function processBillingCheck(deps: BillingMonitorDeps): Promise<void> {
  const balance = await deps.fetchBalanceRub();
  if (balance === null) {
    logger.warn('Баланс облачного биллинга недоступен — проверка пропущена');
    return;
  }
  if (balance < BILLING_ALERT_THRESHOLD_RUB) {
    const text =
      `Баланс аккаунта Яндекс.Облака: ${Math.round(balance)} ₽ — ниже порога ${BILLING_ALERT_THRESHOLD_RUB} ₽. ` +
      'Пополните баланс, иначе облачные сервисы платформы остановятся.';
    await deps.sendAlert(text);
    logger.warn(text);
  } else {
    logger.debug(`Баланс облачного биллинга: ${Math.round(balance)} ₽ (порог ${BILLING_ALERT_THRESHOLD_RUB} ₽)`);
  }
}

/**
 * Worker очереди billing-monitor: ежедневная проверка баланса (09:00).
 * Ошибка sendAlert пробрасывается — BullMQ повторит джобу (attempts/backoff).
 */
export function createBillingMonitorWorker(deps: BillingMonitorDeps): Worker {
  return new Worker(
    BILLING_MONITOR_QUEUE,
    async () => processBillingCheck(deps),
    { connection: { url: configuration().REDIS_URL } },
  );
}