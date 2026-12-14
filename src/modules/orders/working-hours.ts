/**
 * Рабочие часы точки (Раздел 5).
 *
 * Формат workingHours (jsonb tenant_settings) — МАССИВ окон:
 *   [{ "day": "mon", "open": "10:00", "close": "23:00" }, ...]
 * - day: mon|tue|wed|thu|fri|sat|sun (регистр не важен);
 * - open/close: 'HH:MM' (24-часовой формат);
 * - на один день разрешено несколько окон;
 * - ночное окно (close ≤ open) трактуется как переход через полночь
 *   (например, fri 22:00–02:00 = пятница 22:00 → суббота 02:00);
 * - не-массив / пустой массив / ни одной валидной записи → null, что означает
 *   «круглосуточно» (проверка отключена).
 *
 * LEGACY: dict-формат ({ mon: [{open, close}], ... }) встречается только в данных
 * до миграции 002_working_hours_array.sql — парсер его НЕ разбирает и трактует как
 * «круглосуточно». Миграция переводит dict в массив; сиды пишут пустой массив []
 * (демо-тенанты = 24/7), провижининг НОВЫХ тенантов — массив окон 10:00–23:00
 * (проверка часов включена).
 *
 * Проверка времени — Intl.DateTimeFormat с timeZone тенанта (не серверный час):
 * день недели и время берутся в таймзоне точки.
 */

export interface WorkingWindow {
  /** Минуты от полуночи. */
  open: number;
  close: number;
}

/** Расписание: день (mon..sun) → окна. null — круглосуточно. */
export type WorkingHours = Record<string, WorkingWindow[]>;

const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/** 'HH:MM' → минуты от полуночи; null — невалидный формат. */
function parseTime(time: unknown): number | null {
  if (typeof time !== 'string' || !TIME_PATTERN.test(time)) return null;
  const [hours, minutes] = time.split(':');
  return Number(hours) * 60 + Number(minutes);
}

/**
 * Разобрать workingHours из jsonb. Невалильные записи пропускаются;
 * если валирных записей нет — null (круглосуточно).
 */
export function parseWorkingHours(raw: unknown): WorkingHours | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;

  const result: WorkingHours = {};
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const day = typeof record.day === 'string' ? record.day.toLowerCase() : '';
    if (!(DAY_KEYS as readonly string[]).includes(day)) continue;
    const open = parseTime(record.open);
    const close = parseTime(record.close);
    if (open === null || close === null) continue;
    const windows = result[day] ?? (result[day] = []);
    windows.push({ open, close });
  }

  return Object.keys(result).length > 0 ? result : null;
}

/** День недели в таймзоне: 'mon'..'sun' либо null (таймзона невалидна). */
function weekdayInTimezone(at: Date, timeZone: string): string | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hourCycle: 'h23',
    }).formatToParts(at);
    const weekday = parts.find((p) => p.type === 'weekday')?.value ?? '';
    const key = weekday.slice(0, 3).toLowerCase();
    return (DAY_KEYS as readonly string[]).includes(key) ? key : null;
  } catch {
    return null; // невалидный timeZone — проверка отключена (круглосуточно)
  }
}

/** Минуты от полуночи в таймзоне (null — таймзона невалидна). */
function minutesInTimezone(at: Date, timeZone: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(at);
    const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? Number.NaN);
    const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? Number.NaN);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
    return hour * 60 + minute;
  } catch {
    return null;
  }
}

/** Предыдущий день недели (mon→sun цикл). */
function previousDay(day: string): string {
  const index = DAY_KEYS.indexOf(day as (typeof DAY_KEYS)[number]);
  return DAY_KEYS[(index + 6) % 7]!;
}

/**
 * Точка принимает заказ в момент `at` (часы в таймзоне `timeZone`).
 * hours = null (круглосуточно / не-массив / невалидна таймзона) → всегда true.
 *
 * Покрытие момента:
 *  - окно СЕГОДНЯШНИЙ день: open ≤ m < close (close открыта — заказ «до close»);
 *  - ночное окно ВЧЕРАШНИЙ день (close ≤ open): m < close (переход через полночь).
 */
export function isWithinWorkingHours(hours: WorkingHours | null, timeZone: string, at: Date): boolean {
  if (hours === null) return true;

  const day = weekdayInTimezone(at, timeZone);
  const minutes = minutesInTimezone(at, timeZone);
  if (day === null || minutes === null) return true; // таймзона невалидна — не ломаем заказ

  const today = hours[day] ?? [];
  for (const window of today) {
    if (window.close > window.open) {
      // Обычное окно: [open, close).
      if (minutes >= window.open && minutes < window.close) return true;
    } else if (minutes >= window.open) {
      // Ночное окно, НАЧИНАЮЩЕЕ сегодня: покрывает от open до полночи.
      return true;
    }
  }
  // Ночные окна вчерашнего дня, покрывающие полночь: [00:00, close).
  const yesterday = hours[previousDay(day)] ?? [];
  for (const window of yesterday) {
    if (window.close <= window.open && minutes < window.close) return true;
  }
  return false;
}