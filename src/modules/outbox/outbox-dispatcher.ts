import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { asc, eq, isNull } from 'drizzle-orm';
import { db } from '../../database/connection';
import { outboxEvents } from '../../database/schema/public/outbox-events';
import { ClientGateway } from '../realtime/client.gateway';
import { PlatformGateway } from '../realtime/platform.gateway';
import { enqueueNotification, type NotificationJobData } from '../../jobs/notification-job';

/** Интервал опроса очереди outbox. */
const POLL_INTERVAL_MS = 1000;
/** Размер пачки за один проход. */
const BATCH_SIZE = 100;

/** eventType → задача уведомления (шаблон + источник данных). */
const NOTIFICATION_MAP: Record<string, { templateSlug: string; customerFromPayload?: string }> = {
  'order.created': { templateSlug: 'order_created', customerFromPayload: 'customerId' },
  'order.status_changed': { templateSlug: 'order_status_changed', customerFromPayload: 'customerId' },
  'payment.paid': { templateSlug: 'payment_paid', customerFromPayload: 'customerId' },
};

/**
 * Outbox-диспетчер: опрашивает outbox_events (undispatched-хвост),
 * рассылает socket-события в комнаты тенантов и ставит задачи
 * уведомлений в BullMQ. Маркировка dispatchedAt — после успешной
 * обработки (at-least-once; получатели идемпотентны по sequence).
 */
@Injectable()
export class OutboxDispatcher implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxDispatcher.name);
  private timer: NodeJS.Timeout | null = null;
  private draining = false;

  constructor(
    private readonly clientGateway: ClientGateway,
    private readonly platformGateway: PlatformGateway,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.drain();
    }, POLL_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      const rows = await db
        .select()
        .from(outboxEvents)
        .where(isNull(outboxEvents.dispatchedAt))
        .orderBy(asc(outboxEvents.sequence))
        .limit(BATCH_SIZE);

      for (const row of rows) {
        try {
          await this.handle(row);
          await db.update(outboxEvents).set({ dispatchedAt: new Date() }).where(eq(outboxEvents.id, row.id));
        } catch (err) {
          this.logger.error(`Outbox dispatch failed (event ${row.id}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private async handle(row: typeof outboxEvents.$inferSelect): Promise<void> {
    // Socket-событие: 'order.created' → 'order:created'.
    const eventName = row.eventType.replace(/\./g, ':');
    if (row.tenantId) {
      this.clientGateway.emitToTenant(row.tenantId, eventName, row.payload);
    } else {
      this.platformGateway.emitToPlatform(eventName, row.payload);
    }

    // Задача уведомления (если тип события картирован).
    const mapping = NOTIFICATION_MAP[row.eventType];
    if (mapping && row.tenantId) {
      const payload = row.payload as Record<string, unknown>;
      const customerId = typeof payload[mapping.customerFromPayload ?? ''] === 'string' ? String(payload[mapping.customerFromPayload ?? '']) : null;
      const job: NotificationJobData = {
        templateSlug: mapping.templateSlug,
        tenantId: row.tenantId,
        customerId,
        vars: payload,
      };
      await enqueueNotification(job);
    }
  }
}