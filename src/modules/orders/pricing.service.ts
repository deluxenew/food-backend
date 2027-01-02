import { ceilDiv, sumKopecks } from '../../common/money/money';
import type { OrderStatus } from './order-state-machine';

export interface PricingItem {
  quantity: number;
  unitPriceKopecks: number;
  modifiersDeltaKopecks: number;
}

export interface DeliveryPricingInput {
  baseFeeKopecks: number;
  perKmKopecks: number;
  distanceMeters: number;
}

export interface PricingResult {
  subtotalKopecks: number;
  deliveryFeeKopecks: number;
  totalKopecks: number;
}

/**
 * Чистый расчёт суммы заказа (вся арифметика в целых копейках):
 * subtotal = Σ qty × (цена + дельты модификаторов);
 * доставка (T09, целочисленно без float): feeKopecks =
 * ceilDiv(base×1000 + perKm×meters, 100000) × 100 — точная стоимость
 * в «тысячных копейках» (км-делитель × копеек-на-рубль), округление
 * вверх до целого рубля.
 */
export function calculatePricing(
  items: readonly PricingItem[],
  orderType: 'DINE_IN' | 'TAKEAWAY' | 'DELIVERY',
  delivery: DeliveryPricingInput | null,
): PricingResult {
  const subtotalKopecks = sumKopecks(
    items.map((item) => item.quantity * (item.unitPriceKopecks + item.modifiersDeltaKopecks)),
  );

  let deliveryFeeKopecks = 0;
  if (orderType === 'DELIVERY' && delivery) {
    deliveryFeeKopecks =
      ceilDiv(delivery.baseFeeKopecks * 1000 + delivery.perKmKopecks * delivery.distanceMeters, 100000) * 100;
  }

  return { subtotalKopecks, deliveryFeeKopecks, totalKopecks: subtotalKopecks + deliveryFeeKopecks };
}

/**ETA кухни: сумма prep-time позиций + базовая очередь (упрощённая модель). */
export function estimatePreparationMinutes(items: readonly { preparationTimeMin: number; quantity: number }[], queueDepth: number): number {
  const maxPrep = items.reduce((acc, item) => Math.max(acc, item.preparationTimeMin), 0);
  // Параллелизм: суммарное время ≈ max prep + 2 мин на позицию очереди.
  return maxPrep + queueDepth * 2;
}

export type { OrderStatus };