import nodemailer from 'nodemailer';
import { Injectable, Logger } from '@nestjs/common';
import { configuration } from '../../../config/configuration';

export interface EmailPayload {
  to: string;
  subject: string;
  text: string;
}

/**
 * Email-канал (nodemailer, SMTP).
 * SMTP_ENABLED=false (дефолт) — письмо только логируется, не отправляется.
 */
@Injectable()
export class EmailChannel {
  readonly name = 'EMAIL';
  private readonly logger = new Logger(EmailChannel.name);
  private transport: nodemailer.Transporter | null = null;

  async send(payload: EmailPayload): Promise<{ sent: boolean }> {
    const cfg = configuration();
    if (!cfg.SMTP_ENABLED) {
      this.logger.debug(`[email disabled] to=${payload.to} subject=${payload.subject}`);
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