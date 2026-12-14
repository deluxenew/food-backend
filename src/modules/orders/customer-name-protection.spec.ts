/**
 * Юнит: защита имени клиента при записи (4.2).
 *
 * Суть защиты — в SQL: INSERT ... ON CONFLICT DO NOTHING (orders.service),
 * повторный заказ с тем же телефоном имя НЕ переписывает. Юнит покрывает
 * чистую часть решения: выбор имени для ПЕРВОЙ записи и нормализацию
 * телефона (обе функции живут в customer-name.ts и используются сервисом).
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_CUSTOMER_NAME, normalizeCustomerPhone, resolveCustomerNameForInsert } from './customer-name';

describe('resolveCustomerNameForInsert', () => {
  it('переданное имя используется как есть', () => {
    expect(resolveCustomerNameForInsert('Иван')).toBe('Иван');
  });

  it('имя обрезается по краям', () => {
    expect(resolveCustomerNameForInsert('  Анна  ')).toBe('Анна');
  });

  it('undefined / null → дефолт «Гость»', () => {
    expect(resolveCustomerNameForInsert(undefined)).toBe(DEFAULT_CUSTOMER_NAME);
    expect(resolveCustomerNameForInsert(null)).toBe(DEFAULT_CUSTOMER_NAME);
  });

  it('пустая и пробельная строка → дефолт «Гость»', () => {
    expect(resolveCustomerNameForInsert('')).toBe(DEFAULT_CUSTOMER_NAME);
    expect(resolveCustomerNameForInsert('   ')).toBe(DEFAULT_CUSTOMER_NAME);
  });
});

describe('normalizeCustomerPhone', () => {
  it('убирает пробелы, скобки и дефисы', () => {
    expect(normalizeCustomerPhone('+7 (900) 123-45-67')).toBe('+79001234567');
    expect(normalizeCustomerPhone('8 800 555-77-11')).toBe('88005557711');
  });

  it('числа без разделителей не меняются', () => {
    expect(normalizeCustomerPhone('+79001234567')).toBe('+79001234567');
  });

  it('одинаковые номера в разных форматах дают один ключ', () => {
    expect(normalizeCustomerPhone('+7 (900) 123-45-67')).toBe(normalizeCustomerPhone('+7-900-123-45-67'));
  });
});