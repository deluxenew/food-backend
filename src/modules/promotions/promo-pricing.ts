/**
 * Чистый расчёт скидки по промо-акции (все суммы — целые копейки).
 * Вынесен без БД, чтобы покрыться таблицей кейсов и переиспользоваться
 * в создании заказа и в quote-эндпоинте.
 */

export type PromoType = 'PERCENT' | 'FIXED' | 'FREE_DELIVERY';

export interface PromoRule {
  type: PromoType;
  /** PERCENT: 1..100; FIXED: копейки; FREE_DELIVERY: не используется. */
  value: number;
  /** Максимальная скидка (для PERCENT), копейки. */
  maxDiscountKopecks?: number | null;
}

export interface PromoQuoteInput {
  rule: PromoRule;
  subtotalKopecks: number;
  deliveryFeeKopecks: number;
}

/**
 * Возвращает скидку в копейках, ограниченную так, чтобы итог не ушёл в минус.
 * - PERCENT: процент от subtotal, опционально потолок maxDiscount;
 * - FIXED: фиксированная сумма, но не больше subtotal;
 * - FREE_DELIVERY: скидка равна стоимости доставки.
 */
export function computePromoDiscount(input: PromoQuoteInput): number {
  const { rule, subtotalKopecks, deliveryFeeKopecks } = input;
  const subtotal = Math.max(0, Math.trunc(subtotalKopecks));
  const delivery = Math.max(0, Math.trunc(deliveryFeeKopecks));

  let discount = 0;
  switch (rule.type) {
    case 'PERCENT': {
      const percent = Math.min(100, Math.max(0, Math.trunc(rule.value)));
      discount = Math.round((subtotal * percent) / 100);
      if (rule.maxDiscountKopecks != null && rule.maxDiscountKopecks > 0) {
        discount = Math.min(discount, rule.maxDiscountKopecks);
      }
      break;
    }
    case 'FIXED':
      discount = Math.max(0, Math.trunc(rule.value));
      break;
    case 'FREE_DELIVERY':
      discount = delivery;
      break;
  }

  // Скидка на товары не может превышать subtotal; FREE_DELIVERY уже равен
  // доставке и не трогает subtotal.
  if (rule.type !== 'FREE_DELIVERY') {
    discount = Math.min(discount, subtotal);
  } else {
    discount = Math.min(discount, delivery);
  }
  return Math.max(0, discount);
}
