import { describe, expect, it } from 'vitest';
import { assertTransition, isActiveStatus, ORDER_TRANSITIONS, timestampFieldFor } from './order-state-machine';
import { AppError } from '../../common/errors/app-error';

describe('order-state-machine', () => {
  it('разрешённые переходы проходят', () => {
    expect(() => assertTransition('CREATED', 'CONFIRMED')).not.toThrow();
    expect(() => assertTransition('CONFIRMED', 'COOKING')).not.toThrow();
    expect(() => assertTransition('COOKING', 'READY')).not.toThrow();
    expect(() => assertTransition('READY', 'DELIVERING')).not.toThrow();
    expect(() => assertTransition('READY', 'COMPLETED')).not.toThrow();
    expect(() => assertTransition('DELIVERING', 'COMPLETED')).not.toThrow();
  });

  it('отмена доступна из всех активных статусов', () => {
    for (const status of ['CREATED', 'CONFIRMED', 'COOKING', 'READY', 'DELIVERING'] as const) {
      expect(() => assertTransition(status, 'CANCELLED')).not.toThrow();
    }
  });

  it('недопустимые переходы бросают AppError', () => {
    expect(() => assertTransition('CREATED', 'READY')).toThrow(AppError);
    expect(() => assertTransition('COMPLETED', 'CANCELLED')).toThrow(AppError);
    expect(() => assertTransition('CANCELLED', 'CREATED')).toThrow(AppError);
    expect(() => assertTransition('COOKING', 'CONFIRMED')).toThrow(AppError);
  });

  it('терминальные статусы не имеют переходов', () => {
    expect(ORDER_TRANSITIONS.COMPLETED).toHaveLength(0);
    expect(ORDER_TRANSITIONS.CANCELLED).toHaveLength(0);
  });

  it('timestampFieldFor проставляет правильный таймстемп', () => {
    expect(timestampFieldFor('CONFIRMED')).toBe('confirmedAt');
    expect(timestampFieldFor('COOKING')).toBe('cookingAt');
    expect(timestampFieldFor('READY')).toBe('readyAt');
    expect(timestampFieldFor('COMPLETED')).toBe('completedAt');
    expect(timestampFieldFor('CANCELLED')).toBe('cancelledAt');
    expect(timestampFieldFor('CREATED')).toBeNull();
    expect(timestampFieldFor('DELIVERING')).toBeNull();
  });

  it('isActiveStatus покрывает рабочие статусы', () => {
    expect(isActiveStatus('CREATED')).toBe(true);
    expect(isActiveStatus('DELIVERING')).toBe(true);
    expect(isActiveStatus('COMPLETED')).toBe(false);
    expect(isActiveStatus('CANCELLED')).toBe(false);
  });
});