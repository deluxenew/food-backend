import { describe, expect, it } from 'vitest';
import { emailField, identifierField } from './email';

/**
 * S12: нормализация email/идентификаторов в DTO.
 * emailField: trim + lowercase; identifierField: lowercase только email («@»),
 * телефоны не трогаются; сообщения 422 сохраняются.
 */
describe('emailField (S12)', () => {
  it('lowercase + trim нормального email', () => {
    expect(emailField.parse('John@Example.COM')).toBe('john@example.com');
  });

  it('валидирует формат', () => {
    expect(() => emailField.parse('not-an-email')).toThrow();
    expect(() => emailField.parse('')).toThrow();
  });

  it('макс. длина сохраняется', () => {
    expect(() => emailField.parse(`${'a'.repeat(196)}@x.io`)).toThrow();
  });
});

describe('identifierField (S12)', () => {
  it('email-идентификатор → lowercase', () => {
    expect(identifierField('укажите').parse(' User@Example.COM ')).toBe('user@example.com');
  });

  it('телефон не нормализуется (символы/пробелы — на стороне normalizePhone)', () => {
    expect(identifierField('укажите').parse('+7 (900) 123-45-67')).toBe('+7 (900) 123-45-67');
  });

  it('пустой идентификатор → ошибка с переданным сообщением', () => {
    const result = identifierField('Укажите email или телефон').safeParse('');
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toBe('Укажите email или телефон');
    }
  });
});