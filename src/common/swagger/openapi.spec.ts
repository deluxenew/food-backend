/**
 * Юнит: T11 — zod → OpenAPI JSON Schema для ключевых DTO.
 * Схемы строятся из тех же zod-источников, что и zodPipe на контроллерах:
 * структурные поля совпадают с валидацией запросов.
 */
import { describe, expect, it } from 'vitest';
import { zodJsonSchema } from './openapi';
import { loginSchema, refreshSchema } from '../../modules/auth/dto/auth.dto';
import { createOrderSchema } from '../../modules/orders/dto/orders.dto';

function props(schema: Record<string, unknown>): Record<string, Record<string, unknown>> {
  return (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
}

describe('zodJsonSchema (T11)', () => {
  it('loginSchema: email/phone/password/expectedRole', () => {
    const schema = zodJsonSchema(loginSchema) as unknown as Record<string, unknown>;
    expect(schema.type).toBe('object');
    const p = props(schema);
    expect(Object.keys(p)).toEqual(expect.arrayContaining(['email', 'phone', 'password', 'expectedRole']));
    expect(p.password).toMatchObject({ type: 'string' });
  });

  it('refreshSchema: поле refreshToken присутствует', () => {
    const schema = zodJsonSchema(refreshSchema) as unknown as Record<string, unknown>;
    expect(props(schema).refreshToken).toBeDefined();
  });

  it('createOrderSchema: orderType (enum) + items (array)', () => {
    const schema = zodJsonSchema(createOrderSchema) as unknown as Record<string, unknown>;
    const p = props(schema);
    expect(p.orderType).toMatchObject({ enum: ['DINE_IN', 'TAKEAWAY', 'DELIVERY'] });
    expect(p.items).toMatchObject({ type: 'array' });
  });
});