/**
 * B-SA4′ unit: DTO-схемы платформенного CRUD шаблонов уведомлений.
 * Поведенческие инварианты (409 на занятый slug, явный updatedAt при PATCH,
 * деградация send() для удалённых шаблонов) покрыты e2e
 * test/e2e/platform-notification-templates.e2e-spec.ts на реальной БД.
 */
import { describe, expect, it } from 'vitest';
import {
  templateChannelsSchema,
  templateCreateSchema,
  templateIdParamSchema,
  templateSlugSchema,
  templateUpdateSchema,
} from './platform-templates.dto';

const VALID_CREATE = {
  slug: 'order_created',
  titleTemplate: 'Заказ №{{orderNumber}} принят',
  bodyTemplate: 'Ваш заказ №{{orderNumber}} на сумму {{total}} принят.',
  channels: ['PUSH', 'EMAIL'],
};

describe('B-SA4′: DTO шаблонов уведомлений', () => {
  it('slug: конвенция сида — нижний регистр, цифры, подчёркивание/дефис, ≤100', () => {
    expect(templateSlugSchema.parse('order_created')).toBe('order_created');
    expect(templateSlugSchema.parse('promo-2026')).toBe('promo-2026');
    expect(templateSlugSchema.safeParse('Order_Created').success).toBe(false); // верхний регистр
    expect(templateSlugSchema.safeParse('_leading').success).toBe(false); // не алфавитно-цифровой первый символ
    expect(templateSlugSchema.safeParse('').success).toBe(false);
    expect(templateSlugSchema.safeParse('has space').success).toBe(false);
    expect(templateSlugSchema.safeParse('a'.repeat(101)).success).toBe(false); // varchar(100)
    expect(templateSlugSchema.safeParse('a'.repeat(100)).success).toBe(true);
  });

  it('channels: НЕпустой массив PUSH/EMAIL/SMS без дублей (SMS — легаси, допустим)', () => {
    expect(templateChannelsSchema.parse(['PUSH'])).toEqual(['PUSH']);
    expect(templateChannelsSchema.parse(['PUSH', 'EMAIL', 'SMS'])).toEqual(['PUSH', 'EMAIL', 'SMS']);
    expect(templateChannelsSchema.safeParse([]).success).toBe(false); // пустой
    expect(templateChannelsSchema.safeParse(['PUSH', 'PUSH']).success).toBe(false); // дубль
    expect(templateChannelsSchema.safeParse(['SMS']).success).toBe(true);
    expect(templateChannelsSchema.safeParse(['TELEGRAM']).success).toBe(false); // неизвестный канал
    expect(templateChannelsSchema.safeParse('PUSH').success).toBe(false); // не массив
  });

  it('create: title 1–200, body 1–5000, isActive опционален; валидный объект проходит', () => {
    const parsed = templateCreateSchema.parse(VALID_CREATE);
    expect(parsed).toEqual(VALID_CREATE); // isActive отсутствует — дефолт true проставит сервис
    expect(templateCreateSchema.parse({ ...VALID_CREATE, isActive: false }).isActive).toBe(false);
    expect(templateCreateSchema.safeParse({ ...VALID_CREATE, titleTemplate: '' }).success).toBe(false);
    expect(templateCreateSchema.safeParse({ ...VALID_CREATE, titleTemplate: 't'.repeat(201) }).success).toBe(false);
    expect(templateCreateSchema.safeParse({ ...VALID_CREATE, titleTemplate: 't'.repeat(200) }).success).toBe(true);
    expect(templateCreateSchema.safeParse({ ...VALID_CREATE, bodyTemplate: '' }).success).toBe(false);
    expect(templateCreateSchema.safeParse({ ...VALID_CREATE, bodyTemplate: 'b'.repeat(5001) }).success).toBe(false);
    expect(templateCreateSchema.safeParse({ ...VALID_CREATE, bodyTemplate: 'b'.repeat(5000) }).success).toBe(true);
    expect(templateCreateSchema.safeParse({ ...VALID_CREATE, slug: 'BAD SLUG' }).success).toBe(false);
  });

  it('update: частичный (паритет campaignUpdateSchema) — пустой объект валиден (no-op)', () => {
    expect(templateUpdateSchema.parse({}).slug).toBeUndefined();
    expect(templateUpdateSchema.parse({ isActive: false }).isActive).toBe(false);
    expect(templateUpdateSchema.parse({ channels: ['PUSH'] }).channels).toEqual(['PUSH']);
    // Частичная схема НЕ ослабляет инварианты заданных полей.
    expect(templateUpdateSchema.safeParse({ channels: [] }).success).toBe(false);
    expect(templateUpdateSchema.safeParse({ slug: 'Upper' }).success).toBe(false);
    expect(templateUpdateSchema.safeParse({ titleTemplate: 't'.repeat(201) }).success).toBe(false);
  });

  it('id-параметр: только uuid', () => {
    expect(templateIdParamSchema.safeParse('11111111-1111-4111-8111-111111111111').success).toBe(true);
    expect(templateIdParamSchema.safeParse('not-uuid').success).toBe(false);
    expect(templateIdParamSchema.safeParse('').success).toBe(false);
  });
});