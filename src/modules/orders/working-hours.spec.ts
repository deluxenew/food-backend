/**
 * Юнит: рабочие часы точки (Раздел 5).
 * parseWorkingHours: массив-формат, не-массив → null (круглосуточно),
 * пропуск невалидных записей. isWithinWorkingHours: границы окон,
 * ночные окна через полночь, таймзона через Intl.DateTimeFormat.
 *
 * Фиксированные даты (December 2026): 14-го — понедельник, 18-е — пятница,
 * 19-е — суббота, 20-е — воскресенье. Москва = UTC+3 (без DST).
 */
import { describe, expect, it } from 'vitest';
import { isWithinWorkingHours, parseWorkingHours, type WorkingHours } from './working-hours';

const MSK = 'Europe/Moscow';

const WEEKDAYS_10_23: WorkingHours = {
  mon: [{ open: 600, close: 1380 }],
  tue: [{ open: 600, close: 1380 }],
  wed: [{ open: 600, close: 1380 }],
  thu: [{ open: 600, close: 1380 }],
  fri: [{ open: 600, close: 1380 }],
};

describe('parseWorkingHours', () => {
  it('валидный массив окон → расписание в минутах', () => {
    expect(parseWorkingHours([{ day: 'mon', open: '10:00', close: '23:00' }])).toEqual({
      mon: [{ open: 600, close: 1380 }],
    });
  });

  it('день и время — регистронезависимы', () => {
    expect(parseWorkingHours([{ day: 'MON', open: '10:00', close: '23:00' }])).toEqual({
      mon: [{ open: 600, close: 1380 }],
    });
  });

  it('несколько окон на один день собираются в массив', () => {
    expect(
      parseWorkingHours([
        { day: 'sat', open: '10:00', close: '14:00' },
        { day: 'sat', open: '18:00', close: '23:00' },
      ]),
    ).toEqual({ sat: [{ open: 600, close: 840 }, { open: 1080, close: 1380 }] });
  });

  it('пустой массив и не-массив → null (круглосуточно)', () => {
    expect(parseWorkingHours([])).toBeNull();
    expect(parseWorkingHours({ mon: [{ open: '10:00', close: '23:00' }] })).toBeNull(); // dict-формат сидов
    expect(parseWorkingHours('10:00-23:00')).toBeNull();
    expect(parseWorkingHours(null)).toBeNull();
    expect(parseWorkingHours(undefined)).toBeNull();
    expect(parseWorkingHours({})).toBeNull();
  });

  it('невалидные записи пропускаются', () => {
    expect(
      parseWorkingHours([
        { day: 'unday', open: '10:00', close: '23:00' }, // невалидный день
        { day: 'tue', open: '25:00', close: '23:00' }, // невалидное время
        { day: 'wed', open: '10:00', close: 'abc' },
        'строка',
        null,
        { day: 'thu', open: '11:00', close: '20:00' }, // валидная — остаётся
      ]),
    ).toEqual({ thu: [{ open: 660, close: 1200 }] });
  });

  it('все записи невалидны → null (круглосуточно)', () => {
    expect(parseWorkingHours([{ day: 'mon', open: 'bogus', close: '23:00' }])).toBeNull();
  });

  it('ночное окно (close < open) парсится как есть', () => {
    expect(parseWorkingHours([{ day: 'fri', open: '22:00', close: '02:00' }])).toEqual({
      fri: [{ open: 1320, close: 120 }],
    });
  });
});

describe('isWithinWorkingHours', () => {
  it('расписание null → всегда true (круглосуточно)', () => {
    expect(isWithinWorkingHours(null, MSK, new Date('2026-12-20T03:00:00Z'))).toBe(true);
  });

  it('внутри окна → true; до open и после close → false', () => {
    // Понедельник 14.12: 13:00 MSK — внутри 10:00–23:00.
    expect(isWithinWorkingHours(WEEKDAYS_10_23, MSK, new Date('2026-12-14T10:00:00Z'))).toBe(true);
    // 09:30 MSK — до открытия.
    expect(isWithinWorkingHours(WEEKDAYS_10_23, MSK, new Date('2026-12-14T06:30:00Z'))).toBe(false);
    // 23:30 MSK — после закрытия.
    expect(isWithinWorkingHours(WEEKDAYS_10_23, MSK, new Date('2026-12-14T20:30:00Z'))).toBe(false);
  });

  it('границы: open включительно, close исключена', () => {
    // 10:00 MSK ровно (UTC 07:00) — open включён.
    expect(isWithinWorkingHours(WEEKDAYS_10_23, MSK, new Date('2026-12-14T07:00:00Z'))).toBe(true);
    // 22:59 MSK (UTC 19:59) — внутри; 23:00 MSK (UTC 20:00) — close исключён.
    expect(isWithinWorkingHours(WEEKDAYS_10_23, MSK, new Date('2026-12-14T19:59:00Z'))).toBe(true);
    expect(isWithinWorkingHours(WEEKDAYS_10_23, MSK, new Date('2026-12-14T20:00:00Z'))).toBe(false);
  });

  it('выходной без окон → false', () => {
    // Воскресенье 20.12, 13:00 MSK — в расписании только будни.
    expect(isWithinWorkingHours(WEEKDAYS_10_23, MSK, new Date('2026-12-20T10:00:00Z'))).toBe(false);
  });

  it('ночное окно: начало сегодня (пт 23:00 при 22:00–02:00) → true', () => {
    const overnight: WorkingHours = { fri: [{ open: 1320, close: 120 }] };
    // Пятница 18.12, 23:00 MSK = UTC 20:00.
    expect(isWithinWorkingHours(overnight, MSK, new Date('2026-12-18T20:00:00Z'))).toBe(true);
  });

  it('ночное окно: ночная часть на завтра (сб 01:00) → true; ровно 02:00 → false', () => {
    const overnight: WorkingHours = { fri: [{ open: 1320, close: 120 }] };
    // Суббота 19.12, 01:00 MSK = пятница 22:00 UTC.
    expect(isWithinWorkingHours(overnight, MSK, new Date('2026-12-18T22:00:00Z'))).toBe(true);
    // Суббота 02:00 MSK = пятница 23:00 UTC — close исключён.
    expect(isWithinWorkingHours(overnight, MSK, new Date('2026-12-18T23:00:00Z'))).toBe(false);
  });

  it('день недели берётся в таймзоне точки', () => {
    // У точки окна только в субботу:
    const satOnly: WorkingHours = { sat: [{ open: 600, close: 840 }] };
    // Суббота 12:30 MSK = суббота 09:30 UTC → true.
    expect(isWithinWorkingHours(satOnly, MSK, new Date('2026-12-19T09:30:00Z'))).toBe(true);
    // Пятница 23:30 MSK = пятница 20:30 UTC → false.
    expect(isWithinWorkingHours(satOnly, MSK, new Date('2026-12-18T20:30:00Z'))).toBe(false);
  });

  it('таймзона сдвигает момент: 06:30 UTC — это уже 09:30 MSK (до open)', () => {
    // 07:30 UTC = 10:30 MSK → true.
    expect(isWithinWorkingHours(WEEKDAYS_10_23, MSK, new Date('2026-12-14T07:30:00Z'))).toBe(true);
  });

  it('невалидная таймзона → true (проверка не ломает заказ)', () => {
    expect(isWithinWorkingHours(WEEKDAYS_10_23, 'Not/AZone', new Date('2026-12-14T03:00:00Z'))).toBe(true);
  });
});