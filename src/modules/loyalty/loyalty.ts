/**
 * R2.1a: чистые правила лояльности «1 балл = 1 ₽» (без БД/DI).
 * Деньги в копейках, баллы целые: 100 копеек = 1 балл.
 */
import { AppError, ErrorCode } from '../../common/errors/app-error';

export const LOYALTY_DEFAULTS = { enabled: true, earnPercent: 5, maxRedeemPercent: 50 } as const;
export const LOYALTY_MAX_PERCENT = 100;
export const KOPECKS_PER_POINT = 100;

export interface LoyaltySettings {
  enabled: boolean;
  /** % от суммы заказа, начисляемый баллами. */
  earnPercent: number;
  /** Максимум списания: % от суммы заказа. */
  maxRedeemPercent: number;
}

function percent(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > LOYALTY_MAX_PERCENT) {
    return fallback;
  }
  return value;
}

/** jsonb loyalty_settings с защитой от мусорных данных. */
export function parseLoyaltySettings(raw: unknown): LoyaltySettings {
  if (!raw || typeof raw !== 'object') return { ...LOYALTY_DEFAULTS };
  const data = raw as Record<string, unknown>;
  return {
    enabled: data['enabled'] !== false,
    earnPercent: percent(data['earnPercent'], LOYALTY_DEFAULTS.earnPercent),
    maxRedeemPercent: percent(data['maxRedeemPercent'], LOYALTY_DEFAULTS.maxRedeemPercent),
  };
}

/** Баллы за заказ: floor(totalKopecks × earn% / 100 копеек) → баллы. */
export function pointsForOrder(totalKopecks: number, earnPercent: number): number {
  if (totalKopecks <= 0 || earnPercent <= 0) return 0;
  return Math.floor((totalKopecks * earnPercent) / 100 / KOPECKS_PER_POINT);
}

/** Потолок списания для заказа: % от суммы, не больше баланса. */
export function maxRedeemPoints(subtotalKopecks: number, maxRedeemPercent: number, balance: number): number {
  if (subtotalKopecks <= 0 || maxRedeemPercent <= 0 || balance <= 0) return 0;
  const byPercent = Math.floor((subtotalKopecks * maxRedeemPercent) / 100 / KOPECKS_PER_POINT);
  return Math.max(0, Math.min(byPercent, balance));
}

/**
 * Валидация списания в checkout (R2.1b использует; R2.1a даёт правило):
 * положительное целое, в пределах баланса и процента. Возвращает скидку в копейках.
 */
export function redeemDiscountKopecks(points: number, balance: number, subtotalKopecks: number, maxRedeemPercent: number): number {
  if (!Number.isInteger(points) || points < 0) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'Баллы: целое неотрицательное число');
  }
  if (points === 0) return 0;
  if (points > balance) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'Недостаточно баллов', { balance });
  }
  const limit = maxRedeemPoints(subtotalKopecks, maxRedeemPercent, balance);
  if (points > limit) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'Превышен лимит списания баллов', { limit });
  }
  const discount = points * KOPECKS_PER_POINT;
  if (discount > subtotalKopecks) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'Списание больше суммы заказа');
  }
  return discount;
}
