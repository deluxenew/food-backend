import { Injectable, Logger } from '@nestjs/common';
import { configuration } from '../../../config/configuration';

/**
 * SMS-канал: TODO — реальный адаптер (SMS.ru / SMS Center).
 * SMS_ENABLED=false (дефолт) — сообщение только логируется.
 */
@Injectable()
export class SmsChannel {
  readonly name = 'SMS';
  private readonly logger = new Logger(SmsChannel.name);

  async send(phone: string, _text: string): Promise<{ sent: boolean }> {
    const cfg = configuration();
    if (!cfg.SMS_ENABLED) {
      this.logger.debug(`[sms disabled] to=${phone}`);
      return { sent: false };
    }
    // TODO: подключить реальный SMS-провайдер (HTTP API, без нативных модулей).
    this.logger.warn('SMS_ENABLED=true, но адаптер не реализован — сообщение пропущено');
    return { sent: false };
  }
}