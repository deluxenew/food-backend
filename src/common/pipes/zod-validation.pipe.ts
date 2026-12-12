import { Injectable, type ArgumentMetadata, type PipeTransform } from '@nestjs/common';
import type { ZodType } from 'zod';
import { AppError, ErrorCode } from '../errors/app-error';

interface ZodSchemaSet {
  body?: ZodType;
  query?: ZodType;
  /** Именованный @Param('id'): Nest отдаёт meta.type='param' и значение одного параметра. */
  param?: ZodType;
}

/**
 * Zod-валидация всех входов (body/query/params), strip unknown, max lengths —
 * всё задаётся в самих схемах (zod.object по умолчанию strip'ит).
 */
@Injectable()
export class ZodValidationPipe implements PipeTransform<unknown> {
  constructor(private readonly schemas: ZodSchemaSet) {}

  transform(value: unknown, meta: ArgumentMetadata): unknown {
    const schema = this.schemas[meta.type as 'body' | 'query' | 'param'];
    if (!schema) return value;
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Ошибка валидации входных данных', {
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }
    return parsed.data;
  }
}

/** Фабрика: ZodValidationPipe для body/query/params одной роут-схемой. */
export function zodPipe(schemas: ZodSchemaSet): ZodValidationPipe {
  return new ZodValidationPipe(schemas);
}