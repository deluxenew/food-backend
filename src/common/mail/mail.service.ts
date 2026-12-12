import nodemailer from 'nodemailer';
import { Injectable, Logger } from '@nestjs/common';
import { configuration } from '../../config/configuration';

export interface MailPayload {
  to: string;
  subject: string;
  text: string;
}

/**
 * Платформенный email-адаптер (nodemailer, SMTP).
 * SMTP_ENABLED=false (дефолт) — письмо не отправляется, а только логируется;
 * в development тело письма также пишется в лог (видно ссылку сброса без SMTP).
 * Живёт в common, чтобы модули не связывались друг с другом (архитектурные границы).
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private transport: nodemailer.Transporter | null = null;

  async send(payload: MailPayload): Promise<{ sent: boolean }> {
    const cfg = configuration();
    if (!cfg.SMTP_ENABLED) {
      this.logger.log(`[mail disabled] to=${payload.to} subject=${payload.subject}`);
      if (cfg.NODE_ENV === 'development') this.logger.debug(payload.text);
      return { sent: false };
    }
    if (!this.transport) {
      this.transport = nodemailer.createTransport({
        host: cfg.SMTP_HOST,
        port: cfg.SMTP_PORT,
        auth: cfg.SMTP_USER ? { user: cfg.SMTP_USER, pass: cfg.SMTP_PASS } : undefined,
      });
    }
    await this.transport.sendMail({ from: cfg.SMTP_USER || 'noreply@platform.local', ...payload });
    return { sent: true };
  }
}