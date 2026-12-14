/**
 * Правила модификаторов позиции заказа (L5) — чистая функция без БД/DI.
 *
 * Проверяет выбор клиента ({modifierId, optionId}[]) по правилам продукта:
 *  - isRequired: каждый обязательный модификатор продукта должен иметь хотя
 *    бы одну выбранную опцию;
 *  - maxSelect: число выбранных опций одного модификатора не превышает лимит
 *    (дубликаты одной и той же опции тоже считаются выбором).
 *
 * Принадлежность опции модификатору и модификатора продукту проверяется
 * ДО этой функции в createOrder (orders.service) — здесь только правила.
 */
import { AppError, ErrorCode } from '../../common/errors/app-error';

/** Правила модификатора продукта (снимок строк product_modifiers). */
export interface ModifierRule {
  id: string;
  name: string;
  isRequired: boolean;
  maxSelect: number;
}

/** Выбор клиента из DTO заказа: {modifierId, optionId}. */
export interface ModifierSelection {
  modifierId: string;
  optionId: string;
}

/**
 * Бросает AppError(VALIDATION_ERROR, 422), если выбор не удовлетворяет
 * правилам; иначе — молча проходит.
 */
export function assertModifierRules(selections: ModifierSelection[], rules: ModifierRule[]): void {
  const counts = new Map<string, number>();
  for (const sel of selections) {
    counts.set(sel.modifierId, (counts.get(sel.modifierId) ?? 0) + 1);
  }
  const byId = new Map(rules.map((rule) => [rule.id, rule]));

  // Лимит опций: не больше maxSelect на модификатор.
  for (const [modifierId, count] of counts) {
    const rule = byId.get(modifierId);
    if (rule && count > rule.maxSelect) {
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        `Модификатор «${rule.name}»: выбрано ${count} опций, максимум ${rule.maxSelect}`,
        { modifierId, maxSelect: rule.maxSelect, selected: count },
      );
    }
  }

  // Обязательные модификаторы: минимум одна опция каждого.
  for (const rule of rules) {
    if (rule.isRequired && !counts.has(rule.id)) {
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        `Модификатор «${rule.name}» обязателен — выберите опцию`,
        { modifierId: rule.id, required: true },
      );
    }
  }
}