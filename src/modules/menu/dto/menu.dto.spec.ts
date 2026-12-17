/**
 * Unit: DTO-валидация icon (задача A2).
 * Формат "set:name" (iconify): strочные части — [a-z0-9-] без дефисов на краях.
 * Семантика patch: undefined — не менять; null — очистить; строка — установить.
 * Невалидный icon → zod-ошибка → 422 VALIDATION_ERROR (через zodPipe в контроллере).
 */
import { describe, expect, it } from 'vitest';
import { categoryCreateSchema, categoryPatchSchema, productCreateSchema, productPatchSchema } from './menu.dto';

const VALID_ICON = 'fluent-emoji:burrito';

describe('categoryCreateSchema.icon', () => {
  it('валидный icon проходит', () => {
    const res = categoryCreateSchema.safeParse({ name: 'К', slug: 'k-cat', icon: VALID_ICON });
    expect(res.success).toBe(true);
    expect(res.success && res.data.icon).toBe(VALID_ICON);
  });

  it('icon отсутствует — допустимо (optional)', () => {
    const res = categoryCreateSchema.safeParse({ name: 'К', slug: 'k-cat' });
    expect(res.success).toBe(true);
  });

  it('icon: null — допустимо (очистка)', () => {
    const res = categoryCreateSchema.safeParse({ name: 'К', slug: 'k-cat', icon: null });
    expect(res.success).toBe(true);
    expect(res.success && res.data.icon).toBeNull();
  });

  it.each([
    ['заглавные буквы', 'Fluent-Emoji:Burrito'],
    ['без двоеточия', 'fluent-emoji-burrito'],
    ['дефис на краях', 'fluent-emoji:-burrito'],
    ['двойной дефис', 'fluent-emoji:bur--rito'],
    ['пробел', 'fluent emoji:burrito'],
    ['пустая строка', ''],
    ['длина > 64', `${'a'.repeat(60)}:${'b'.repeat(10)}`],
  ])('невалидный icon (%s) → ошибка (422)', (_label, icon) => {
    const res = categoryCreateSchema.safeParse({ name: 'К', slug: 'k-cat', icon });
    expect(res.success).toBe(false);
  });
});

const VALID_UUID = '00000000-0000-4000-8000-000000000001';

describe('productCreateSchema.icon', () => {
  it('валидный icon проходит', () => {
    const res = productCreateSchema.safeParse({
      categoryId: VALID_UUID,
      name: 'Т',
      slug: 't-prod',
      priceKopecks: 100,
      icon: 'fluent-emoji:hot-pepper',
    });
    expect(res.success).toBe(true);
  });

  it('невалидный icon → ошибка (422)', () => {
    const res = productCreateSchema.safeParse({
      categoryId: VALID_UUID,
      name: 'Т',
      slug: 't-prod',
      priceKopecks: 100,
      icon: 'emoji!bad',
    });
    expect(res.success).toBe(false);
  });
});

describe('patch-схемы наследуют icon через .partial()', () => {
  it('categoryPatchSchema: icon undefined — ключ не обязателен (не менять)', () => {
    const res = categoryPatchSchema.safeParse({ name: 'Новое имя' });
    expect(res.success).toBe(true);
    expect(res.success && res.data.icon).toBeUndefined();
  });

  it('categoryPatchSchema: icon null — очищение', () => {
    const res = categoryPatchSchema.safeParse({ icon: null });
    expect(res.success).toBe(true);
    expect(res.success && res.data.icon).toBeNull();
  });

  it('categoryPatchSchema: невалидный icon → ошибка', () => {
    const res = categoryPatchSchema.safeParse({ icon: 'NOT-VALID' });
    expect(res.success).toBe(false);
  });

  it('productPatchSchema: icon undefined / null / строка — все три семантики', () => {
    expect(productPatchSchema.safeParse({ name: 'X' }).success).toBe(true);
    expect(productPatchSchema.safeParse({ icon: null }).success).toBe(true);
    expect(productPatchSchema.safeParse({ icon: VALID_ICON }).success).toBe(true);
    expect(productPatchSchema.safeParse({ icon: 'Bad Icon' }).success).toBe(false);
  });
});