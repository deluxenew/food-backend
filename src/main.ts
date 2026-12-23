import 'reflect-metadata';
import express from 'express';
import helmet from 'helmet';
import pino from 'pino';
import pinoHttp from 'pino-http';
import { NestFactory } from '@nestjs/core';
import { VersioningType } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import { AppModule } from './app.module';
import { configuration } from './config/configuration';
import { parseTrustProxy, resolveSwaggerEnabled } from './config/env.schema';
import { buildAllowedOrigins, isOriginAllowed } from './common/http/cors-origins';
import { mountUploadsStatic } from './common/http/uploads-static';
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

  // S11: trust proxy — только за доверенным реверс-прокси (nginx/traefik): корректный
  // client IP для IP-лимитов (throttler, login brute-force). По умолчанию НЕ задаётся:
  // при прямом доступе без прокси X-Forwarded-For подделывается и IP-лимиты обходятся.
  const trustProxy = parseTrustProxy(env.TRUST_PROXY);
  if (trustProxy !== null) {
    app.getHttpAdapter().getInstance().set('trust proxy', trustProxy);
  }

  // CORS: платформенный домен + поддомены тенантов + явный whitelist.
  // Предикат общий с CSRF-guard'ом cookie-эндпоинтов (S3) — cors-origins.ts.
  const allowedOrigins = buildAllowedOrigins(env);
  app.enableCors({
    origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
      // Сервер-серверные запросы (curl, health-проверки) без Origin.
      if (!origin) return callback(null, true);
      if (isOriginAllowed(origin, allowedOrigins, env)) return callback(null, true);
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

  // Загруженные фото (файлы тенантов, аватары): статика ВНЕ /api-префикса,
  // CORP: cross-origin для всех ответов /uploads (см. uploads-static.ts).
  // Шаг 3 deployment.md: при STORAGE_PROVIDER=yandex_cloud файлы раздаются из
  // бакета (публичные URL провайдера) — локальная статика НЕ монтируется;
  // новые файлы на диск не пишутся, legacy-ссылки перенесены migrate:files.
  if (env.STORAGE_PROVIDER === 'local') {
    mountUploadsStatic(app.getHttpAdapter().getInstance() as express.Express, env.UPLOAD_DIR);
  }

  // Swagger: /api/docs. S11: в production по умолчанию ВЫКЛЮЧЕН (SWAGGER_ENABLED).
  const swaggerEnabled = resolveSwaggerEnabled(env);
  if (swaggerEnabled) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Shawarma Platform API')
      .setDescription('Multi-tenant SaaS API: меню, заказы, очередь, доставка, платежи, реклама, аналитика')
      .setVersion('1')
      .addBearerAuth()
      .addApiKey({ type: 'apiKey', name: 'X-Tenant-Slug', in: 'header' }, 'tenant-slug')
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('api/docs', app, document);
  }

  await app.listen(env.PORT);
  app.enableShutdownHooks();
  logger.info(
    `API запущен на порту ${env.PORT}` +
      (swaggerEnabled ? ' (docs: /api/docs)' : '') +
      ' (health: /health/ready)',
  );
}

void bootstrap().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Фатальная ошибка запуска:', err);
  process.exit(1);
});