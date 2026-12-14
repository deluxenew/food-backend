/**
 * Имя и телефон клиента при создании заказа (4.2, защита имени).
 *
 * Защита имени: имя фиксируется ТОЛЬКО при первой записи клиента
 * (INSERT ... ON CONFLICT DO NOTHING). Последующие заказы с тем же телефоном
 * имя НЕ переписывают — стабильные данные для CRM/аналитики; изменения имени
 * идут через редактирование клиента, а не побочный эффект заказа.
 */

/** Имя гостя, если имя в запросе не передано (или пустое). */
export const DEFAULT_CUSTOMER_NAME = 'Гость';

/** Нормализация телефона: убираем пробелы, скобки и дефисы. */
export function normalizeCustomerPhone(raw: string): string {
  return raw.replace(/[\s()-]/g, '');
}

/**
 * Имя для первой записи клиента: переданное (обрезанное) либо дефолт «Гость».
 * Пустая/пробельная строка приравнивается к отсутствию имени.
 */
export function resolveCustomerNameForInsert(name?: string | null): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  return trimmed.length > 0 ? trimmed : DEFAULT_CUSTOMER_NAME;
}