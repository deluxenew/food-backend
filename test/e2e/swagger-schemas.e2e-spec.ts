/**
 * E2E (T11): Swagger-документ содержит схемы запросов ключевых DTO
 * (auth login/refresh/logout, orders create). Схемы генерируются из тех же
 * zod-источников, что валидирует zodPipe (`z.toJSONSchema`, без новых
 * зависимостей). Приёмка T11.4: в swagger JSON есть схемы перечисленных
 * эндпоинтов.
 * Требует инфраструктуры: PostgreSQL/Redis (globalSetup e2e).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type INestApplication } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import { AppModule } from '../../src/app.module';

let app: INestApplication;
let document: OpenAPIObject;

/** Узкий срез PathObject: только requestBody.content для assert'ов. */
interface BodyHost {
  requestBody?: { content?: Record<string, { schema?: unknown }> };
}

describe('Swagger-схемы запросов (T11)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });
    await app.init();
    const config = new DocumentBuilder().setTitle('Shawarma Platform API').setVersion('1').build();
    document = SwaggerModule.createDocument(app, config);
  });

  afterAll(async () => {
    await app?.close();
  });

  /** requestBody.schema POST-операции, путь которой заканчивается суффиксом. */
  function postBodySchema(pathSuffix: string): Record<string, unknown> | undefined {
    const pathKey = Object.keys(document.paths).find((k) => k.endsWith(pathSuffix));
    expect(pathKey, `путь ${pathSuffix} не найден в Swagger`).toBeDefined();
    const operation = pathKey ? (document.paths[pathKey] as BodyHost | undefined)?.post : undefined;
    return operation?.requestBody?.content?.['application/json']?.schema as Record<string, unknown> | undefined;
  }

  function schemaProps(schema: Record<string, unknown> | undefined): Record<string, Record<string, unknown>> {
    return (schema?.properties ?? {}) as Record<string, Record<string, unknown>>;
  }

  it('POST /auth/login: тело — email/phone/password/expectedRole', () => {
    const schema = postBodySchema('/auth/login');
    expect(schema?.type).toBe('object');
    const p = schemaProps(schema);
    expect(Object.keys(p)).toEqual(expect.arrayContaining(['email', 'phone', 'password', 'expectedRole']));
    expect(p.password).toMatchObject({ type: 'string' });
  });

  it('POST /auth/refresh и /auth/logout: тело — refreshToken', () => {
    for (const suffix of ['/auth/refresh', '/auth/logout']) {
      const p = schemaProps(postBodySchema(suffix));
      expect(p.refreshToken, `${suffix}: поле refreshToken`).toBeDefined();
    }
  });

  it('POST /orders: тело — orderType (enum) и items (array)', () => {
    const schema = postBodySchema('/orders');
    expect(schema?.type).toBe('object');
    const p = schemaProps(schema);
    expect(p.orderType).toMatchObject({ enum: ['DINE_IN', 'TAKEAWAY', 'DELIVERY'] });
    expect(p.items).toMatchObject({ type: 'array' });
  });
});