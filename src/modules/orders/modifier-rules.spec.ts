/**
 * Юнит: правила модификаторов (L5) — обязательные и лимит maxSelect.
 * Чистая функция: БД/DI не нужны, ошибки — AppError(VALIDATION_ERROR).
 */
import { describe, expect, it } from 'vitest';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { assertModifierRules, type ModifierRule, type ModifierSelection } from './modifier-rules';

const SIZE: ModifierRule = { id: 'mod-size', name: 'Размер', isRequired: true, maxSelect: 1 };
const CRUST: ModifierRule = { id: 'mod-crust', name: 'Тесто', isRequired: false, maxSelect: 2 };

function sel(modifierId: string, optionId: string): ModifierSelection {
  return { modifierId, optionId };
}

describe('assertModifierRules', () => {
  it('пустой выбор и пустые правила — без ошибок', () => {
    expect(() => assertModifierRules([], [])).not.toThrow();
    expect(() => assertModifierRules([sel('mod-size', 'opt-1')], [CRUST])).not.toThrow();
  });

  it('обязательный модификатор не выбран → VALIDATION_ERROR с details', () => {
    try {
      assertModifierRules([sel('mod-crust', 'opt-thin')], [SIZE, CRUST]);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      const e = err as AppError;
      expect(e.code).toBe(ErrorCode.VALIDATION_ERROR);
      expect(e.httpStatus).toBe(422);
      expect(e.details).toEqual({ modifierId: 'mod-size', required: true });
      expect(e.message).toContain('Размер');
    }
  });

  it('обязательный модификатор выбран — проходит (даже с лишними опциями)', () => {
    expect(() =>
      assertModifierRules([sel('mod-size', 'opt-30'), sel('mod-crust', 'opt-thin')], [SIZE, CRUST]),
    ).not.toThrow();
  });

  it('превышен maxSelect (1 опция лимита, выбрано 2) → VALIDATION_ERROR', () => {
    try {
      assertModifierRules(
        [sel('mod-size', 'opt-30'), sel('mod-size', 'opt-40'), sel('mod-crust', 'opt-thin')],
        [SIZE, CRUST],
      );
      expect.unreachable();
    } catch (err) {
      const e = err as AppError;
      expect(e.code).toBe(ErrorCode.VALIDATION_ERROR);
      expect(e.details).toEqual({ modifierId: 'mod-size', maxSelect: 1, selected: 2 });
    }
  });

  it('в пределах maxSelect (2 из 2) — проходит', () => {
    expect(() =>
      assertModifierRules([sel('mod-size', 'opt-30'), sel('mod-crust', 'opt-thin'), sel('mod-crust', 'opt-thick')], [SIZE, CRUST]),
    ).not.toThrow();
  });

  it('дубликат одной опции считается выбором (maxSelect=1, одна опция дважды → ошибка)', () => {
    try {
      assertModifierRules([sel('mod-size', 'opt-30'), sel('mod-size', 'opt-30')], [SIZE]);
      expect.unreachable();
    } catch (err) {
      const e = err as AppError;
      expect(e.details).toEqual({ modifierId: 'mod-size', maxSelect: 1, selected: 2 });
    }
  });

  it('выбор модификатора, которого нет в правилах продукта, не ломает проверку обязательных', () => {
    // Чужой/неизвестный modifierId: правила по нему отсутствуют — maxSelect
    // не проверяется (принадлежность валидируется в createOrder до вызова).
    expect(() => assertModifierRules([sel('mod-size', 'opt-30'), sel('mod-x', 'opt-x')], [SIZE, CRUST])).not.toThrow();
  });
});