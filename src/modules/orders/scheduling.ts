/**
 * Правила предзаказа ко времени. Чистая функция без БД и Nest —
 * переиспользуется в createOrder и покрывается unit-тестами.
 */

export const MAX_SCHEDULE_DAYS = 7;
/** Минимальный зазор между оформлением и желаемым временем, минуты. */
export const MIN_SCHEDULE_LEAD_MINUTES = 15;

export class SchedulingError extends Error {}

/**
 * Проверяет и возвращает дату предзаказа.
 * Пустое значение → null (заказ «сейчас»).
 * Некорректная/прошлая/слишком дальняя дата → SchedulingError.
 */
export function parseScheduledAt(
  value: string | Date | null | undefined,
  now: Date = new Date(),
): Date | null {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new SchedulingError('Некорректное время предзаказа');
  }
  const min = now.getTime() + MIN_SCHEDULE_LEAD_MINUTES * 60_000;
  if (date.getTime() < min) {
    throw new SchedulingError('Время предзаказа должно быть не раньше чем через 15 минут');
  }
  const max = now.getTime() + MAX_SCHEDULE_DAYS * 24 * 60 * 60 * 1000;
  if (date.getTime() > max) {
    throw new SchedulingError(`Предзаказ доступен не более чем на ${MAX_SCHEDULE_DAYS} дней вперёд`);
  }
  return date;
}
