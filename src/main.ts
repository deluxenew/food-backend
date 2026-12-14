import 'reflect-metadata';
import express from 'express';
import helmet from 'helmet';
import path from 'node:path';
import pino from 'pino';
import pinoHttp from 'pino-http';
import { NestFactory } from '@nestjs/core';
import { VersioningType } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import { AppModule } from './app.module';
import { configuration } from './config/configuration';
import { healthRouter } from './health/health.router';

const UUID_PATTERN = /^[0-9a-f-]{36}$/i;

async function bootstrap(): Promise<void> {
  const env = configuration();
  const app = await NestFactory.create(AppModule, { bufferLogs: true });

  // Логгер: pino-http, request-id связывается с RequestIdMiddleware.
  const logger = pino({ level: env.LOG_LEVEL });
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => {
        const incoming = req.headers['x-request-id'];
        const id = typeof incoming === 'string' && UUID_PATTERN.test(incoming) ? incoming : randomUUID();
        req.id = id;
        return id;
      },
      customLogLevel: (_req, res, err) => {
        if (err || res.statusCode >= 500) return 'error';
        if (res.statusCode >= 400) return 'warn';
        return 'info';
      },
    }),
  );

  app.use(helmet());

  // CORS: платформенный домен + поддомены тенантов + явный whitelist.
  const allowedOrigins = new Set<string>([`https://${env.PLATFORM_DOMAIN}`]);
  for (const extra of env.CORS_EXTRA_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)) {
    allowedOrigins.add(extra);
  }
  app.enableCors({
    origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
      // Сервер-серверные запросы (curl, health-проверки) без Origin.
      if (!origin) return callback(null, true);
      if (allowedOrigins.has(origin)) return callback(null, true);
      // Поддомены тенантов: *.${TENANT_DOMAIN_SUFFIX}.
      if (env.TENANT_DOMAIN_SUFFIX && env.TENANT_DOMAIN_SUFFIX !== 'localhost' && origin.endsWith(`.${env.TENANT_DOMAIN_SUFFIX}`)) {
        return callback(null, true);
      }
      // Dev: любой localhost-порт.
      if (env.NODE_ENV === 'development' && /^http:\/\/localhost(:\d+)?$/.test(origin)) {
        return callback(null, true);
      }
      return callback(new Error('CORS: origin не разрешён'), false);
    },
    credentials: true,
  });

  // REST: префикс /api + URI-версионирование v1.
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1', prefix: 'v' });

  // Тело с verify → rawBody (HMAC вебхуков, хеш идемпотентности).
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = buf;
      },
    }),
  );

  // Health вне /api-префикса и версионирования (ops-эндпоинты).
  app.use('/health', healthRouter);

  // Загруженные фото (POST /admin/menu/uploads): статика ВНЕ /api-префикса.
  // CORP: cross-origin — helmet по умолчанию same-origin, и картинки меню
  // с другого origin (домен фронтенда) не загрузились бы в браузере.
  app.use(
    '/uploads',
    express.static(path.resolve(env.UPLOAD_DIR), {
      fallthrough: true,
      setHeaders: (res) => {
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      },
    }),
  );

  // Swagger: /api/docs.
  const swaggerConfig = new DocumentBuilder()
    .setTitle('Shawarma Platform API')
    .setDescription('Multi-tenant SaaS API: меню, заказы, очередь, доставка, платежи, реклама, аналитика')
    .setVersion('1')
    .addBearerAuth()
    .addApiKey({ type: 'apiKey', name: 'X-Tenant-Slug', in: 'header' }, 'tenant-slug')
    .build();
  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('api/docs', app, document);

  await app.listen(env.PORT);
  app.enableShutdownHooks();
  logger.info(`API запущен на порту ${env.PORT} (docs: /api/docs, health: /health/ready)`);
}

void bootstrap().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Фатальная ошибка запуска:', err);
  process.exit(1);
});