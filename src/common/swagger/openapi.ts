import type { SchemaObject } from '@nestjs/swagger';
import { z } from 'zod';

/**
 * T11: zod-схема запроса → JSON Schema для Swagger (`/api/docs`).
 *
 * DTO остаются единственным источником правды (zodPipe на контроллерах);
 * здесь — зеркало схемы запроса в OpenAPI без новых зависимостей
 * (zod v4 `z.toJSONSchema`, stdlib). `io: 'input'`: поля с default
 * (например, modifiers в позициях заказа) опциональны на входе.
 *
 * Минимально-инвазивно: схемы привязываются инлайном через
 * `@ApiBody({ schema: zodJsonSchema(dtoSchema) })` у ключевых эндпоинтов
 * (auth login/refresh/logout, orders create) — @nestjs/swagger не умеет
 * регистрировать именованные компоненты из zod без кодогенерации.
 */
export function zodJsonSchema<T extends z.ZodType>(schema: T): SchemaObject {
  return z.toJSONSchema(schema, { io: 'input' }) as unknown as SchemaObject;
}