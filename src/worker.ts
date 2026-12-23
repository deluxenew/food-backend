import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import pino from 'pino';
import { JobsModule } from './jobs/jobs.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { TelegramService } from './modules/notifications/telegram.service';
import { createTelegramBot } from './modules/notifications/telegram-bot';
import { configuration } from './config/configuration';
import { pool } from './database/connection';
import { closeRedis } from './database/redis';
import { closeQueues } from './jobs/queues';

/** Минимальный контекст воркера: только джобы (без HTTP/sockets). */
@Module({ imports: [JobsModule, NotificationsModule] })
export class WorkerModule {}

async function bootstrap(): Promise<void> {
  const env = configuration();
  const logger = pino({ level: env.LOG_LEVEL });
  const app = await NestFactory.create(WorkerModule, { logger: [logger as never] });

  // Явная инициализация: lifecycle-хуки (onApplicationBootstrap → воркеры BullMQ
  // + repeat-джобы) выполняются только при app.init()/app.listen(); без этого
  // воркеры не создаются и джобы копятся в очередях.
  await app.init();

  app.enableShutdownHooks();
  logger.info('Worker запущен (notifications + nightly aggregation)');

  // R1.2a: Telegram-бот long-polling только в worker-процессе и только с токеном.
  let bot: ReturnType<typeof createTelegramBot> | null = null;
  if (env.TELEGRAM_BOT_TOKEN) {
    bot = createTelegramBot(app.get(TelegramService), env.TELEGRAM_BOT_TOKEN);
    void bot.start().catch((err) => {
      logger.error({ err }, 'Telegram bot polling failed');
    });
    logger.info('Telegram bot запущен (long-polling)');
  }

  const shutdown = async () => {
    await bot?.stop().catch(() => undefined);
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