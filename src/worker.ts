import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import pino from 'pino';
import { JobsModule } from './jobs/jobs.module';
import { configuration } from './config/configuration';
import { pool } from './database/connection';
import { closeRedis } from './database/redis';
import { closeQueues } from './jobs/queues';

/** Минимальный контекст воркера: только джобы (без HTTP/sockets). */
@Module({ imports: [JobsModule] })
export class WorkerModule {}

async function bootstrap(): Promise<void> {
  const env = configuration();
  const logger = pino({ level: env.LOG_LEVEL });
  const app = await NestFactory.create(WorkerModule, { logger: [logger as never] });

  app.enableShutdownHooks();
  logger.info('Worker запущен (notifications + nightly aggregation)');

  const shutdown = async () => {
    await app.close();
    await closeQueues();
    await closeRedis();
    await pool.end();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

void bootstrap().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Фатальная ошибка worker-а:', err);
  process.exit(1);
});