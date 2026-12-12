import { describe, expect, it } from 'vitest';
import { renderTemplate } from './template-renderer';

describe('renderTemplate', () => {
  it('подставляет плейсхолдеры', () => {
    expect(renderTemplate('Заказ №{{orderNumber}} готов', { orderNumber: 42 })).toBe('Заказ №42 готов');
  });

  it('поддерживает пробелы вокруг имени', () => {
    expect(renderTemplate('{{ orderNumber }}', { orderNumber: 7 })).toBe('7');
  });

  it('неизвестный плейсхолдер остаётся как есть', () => {
    expect(renderTemplate('Привет, {{name}}!', {})).toBe('Привет, {{name}}!');
  });

  it('null/undefined значения не подставляются', () => {
    expect(renderTemplate('{{a}}-{{b}}', { a: null, b: undefined })).toBe('{{a}}-{{b}}');
  });

  it('числа и строки приводятся к строке', () => {
    expect(renderTemplate('{{total}} {{reason}}', { total: 1500, reason: 'нет продуктов' })).toBe('1500 нет продуктов');
  });

  it('текст без плейсхолдеров не меняется', () => {
    expect(renderTemplate('обычный текст', {})).toBe('обычный текст');
  });
});