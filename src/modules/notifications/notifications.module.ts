import { Module } from '@nestjs/common';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { WebPushChannel } from './channels/webpush.channel';
import { EmailChannel } from './channels/email.channel';
import { SmsChannel } from './channels/sms.channel';

@Module({
  controllers: [NotificationsController],
  providers: [NotificationsService, WebPushChannel, EmailChannel, SmsChannel],
  exports: [NotificationsService],
})
export class NotificationsModule {}