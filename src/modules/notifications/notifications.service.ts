import { Injectable, Logger } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../../database/connection';
import { notificationTemplates } from '../../database/schema/public/notification-templates';
import { notificationLog } from '../../database/schema/public/notification-log';
import { pushSubscriptions } from '../../database/schema/public/push-subscriptions';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { renderTemplate } from './template-renderer';
import { resolveOrderCustomerId } from './order-customer';
import { WebPushChannel } from './channels/webpush.channel';
import { EmailChannel } from './channels/email.channel';
import { SmsChannel } from './channels/sms.channel';

export interface SendNotificationInput {
  tenantId: string;
  templateSlug: string;
  customerId?: string | null;
  userId?: string | null;
  phone?: string | null;
  email?: string | null;
  vars?: Record<string, string | number | null | undefined>;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly webpush: WebPushChannel,
    private readonly email: EmailChannel,
    private readonly sms: SmsChannel,
  ) {}

  /**
   * Отправка по шаблону: рендер title/body, диспетч по каналам шаблона,
   * запись в notification_log (QUEUED → SENT/FAILED) для каждого канала.
   */
  async send(input: SendNotificationInput): Promise<void> {
    const [template] = await db
      .select()
      .from(notificationTemplates)
      .where(and(eq(notificationTemplates.slug, input.templateSlug), eq(notificationTemplates.isActive, true)))
      .limit(1);
    if (!template) {
      this.logger.warn(`Шаблон уведомления не найден: ${input.templateSlug}`);
      return;
    }

    // customerId для адресации каналов. Часть событий (queue.order_ready,
    // order.status_changed из очереди) не несёт customerId в payload —
    // резолвим его из тенантового заказа по vars.orderId (арх-правило 5 —
    // хелпер order-customer.ts, доступ только через withTenantTx).
    // Заказ гостевой (customer_id NULL) или не найден — получателя нет:
    // логируем и пропускаем (Push-подписки ключуются по customerId).
    let customerId = input.customerId ?? null;
    if (!customerId) {
      const orderId = typeof input.vars?.orderId === 'string' ? input.vars.orderId : null;
      if (orderId) customerId = await resolveOrderCustomerId(input.tenantId, orderId);
      if (!customerId) {
        this.logger.warn(`Уведомление ${input.templateSlug} пропущено: заказ не найден или гостевой (orderId=${orderId ?? 'нет в payload'})`);
        return;
      }
    }

    const vars = input.vars ?? {};
    const title = renderTemplate(template.titleTemplate, vars);
    const body = renderTemplate(template.bodyTemplate, vars);

    for (const channel of template.channels) {
      const logId = await this.logQueued(input.tenantId, input.templateSlug, channel, customerId, input.userId ?? null);
      try {
        if (channel === 'PUSH') {
          await this.webpush.send(input.tenantId, { title, body }, customerId, input.userId ?? null);
        } else if (channel === 'EMAIL') {
          if (input.email) await this.email.send({ to: input.email, subject: title, text: body });
        } else if (channel === 'SMS') {
          if (input.phone) await this.sms.send(input.phone, body);
        } else {
          this.logger.warn(`Неизвестный канал уведомления: ${channel}`);
          continue;
        }
        await db
          .update(notificationLog)
          .set({ status: 'SENT', sentAt: new Date() })
          .where(eq(notificationLog.id, logId));
      } catch (err) {
        await db
          .update(notificationLog)
          .set({ status: 'FAILED', error: err instanceof Error ? err.message : String(err) })
          .where(eq(notificationLog.id, logId));
      }
    }
  }

  /** Регистрация push-подписки (upsert по endpoint). */
  async subscribePush(input: {
    tenantId: string;
    customerId?: string | null;
    userId?: string | null;
    endpoint: string;
    p256dh: string;
    auth: string;
  }): Promise<void> {
    await db
      .insert(pushSubscriptions)
      .values({
        tenantId: input.tenantId,
        customerId: input.customerId ?? null,
        userId: input.userId ?? null,
        endpoint: input.endpoint,
        p256dh: input.p256dh,
        auth: input.auth,
        lastSeenAt: new Date(),
      })
      .onConflictDoUpdate({
        target: pushSubscriptions.endpoint,
        set: { lastSeenAt: new Date(), customerId: input.customerId ?? null, userId: input.userId ?? null },
      });
  }

  /** Отписка по endpoint (проверка тенанта). */
  async unsubscribePush(tenantId: string, endpoint: string): Promise<void> {
    const deleted = await db
      .delete(pushSubscriptions)
      .where(and(eq(pushSubscriptions.tenantId, tenantId), eq(pushSubscriptions.endpoint, endpoint)))
      .returning({ id: pushSubscriptions.id });
    if (deleted.length === 0) throw new AppError(ErrorCode.NOT_FOUND, 'Подписка не найдена');
  }

  /** Журнал уведомлений точки (персонал). */
  async listLog(tenantId: string, limit = 50) {
    return db
      .select()
      .from(notificationLog)
      .where(eq(notificationLog.tenantId, tenantId))
      .orderBy(desc(notificationLog.createdAt))
      .limit(limit);
  }

  private async logQueued(tenantId: string, slug: string, channel: string, customerId: string | null, userId: string | null): Promise<string> {
    const [row] = await db
      .insert(notificationLog)
      .values({
        tenantId,
        customerId,
        userId,
        templateSlug: slug,
        channel,
        status: 'QUEUED',
      })
      .returning({ id: notificationLog.id });
    return row!.id;
  }
}