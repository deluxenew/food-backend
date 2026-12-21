import { Module } from '@nestjs/common';
import { configuration } from '../../config/configuration';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { PlatformTemplatesController } from './platform-templates.controller';
import { PlatformTemplatesService } from './platform-templates.service';
import { TelegramService } from './telegram.service';
import { WebPushChannel } from './channels/webpush.channel';
import { EmailChannel } from './channels/email.channel';
import { SmsChannel } from './channels/sms.channel';
import { TELEGRAM_TRANSPORT, createTelegramTransport } from './channels/telegram.transport';

@Module({
  controllers: [NotificationsController, PlatformTemplatesController],
  providers: [
    NotificationsService,
    PlatformTemplatesService,
    TelegramService,
    WebPushChannel,
    EmailChannel,
    SmsChannel,
    {
      provide: TELEGRAM_TRANSPORT,
      useFactory: () => {
        const cfg = configuration();
        return createTelegramTransport(cfg.TELEGRAM_BOT_TOKEN, cfg.TELEGRAM_TRANSPORT);
      },
    },
  ],
  exports: [NotificationsService, TelegramService],
})
export class NotificationsModule {}