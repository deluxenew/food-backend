import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../../database/connection';
import { configuration } from '../../config/configuration';
import { outboxEvents } from '../../database/schema/public/outbox-events';
import { ClientGateway } from '../realtime/client.gateway';
import { StaffGateway } from '../realtime/staff.gateway';
import { PlatformGateway } from '../realtime/platform.gateway';
import { projectClientEvent } from '../realtime/client-event-projector';
import { enqueueNotification, type NotificationJobData } from '../../jobs/notification-job';
import { enqueueFileCleanup } from '../../jobs/file-cleanup-job';
import { TelegramService } from '../notifications/telegram.service';
import { processRefund } from './refund-processor';
import { accrueForCompletedOrder } from '../loyalty/loyalty-processor';

/** Интервал опроса очереди outbox. */
const POLL_INTERVAL_MS = 1000;
/** Размер пачки за один проход. */
const BATCH_SIZE = 100;
/**
 * Advisory-lock диспетчера (xact-уровень, освобождается на commit/rollback
 * транзакции драйна): из нескольких инстансов приложения драйнит только один.
 * Seed 420001 — отдельное пространство от tenant-лока очереди (420002).
 */
const OUTBOX_ADVISORY_LOCK = 420001;

/** eventType → задача уведомления (шаблон + источник данных). */
const NOTIFICATION_MAP: Record<string, { templateSlug: string; customerFromPayload?: string }> = {
  'order.created': { templateSlug: 'order_created', customerFromPayload: 'customerId' },
  'order.status_changed': { templateSlug: 'order_status_changed', customerFromPayload: 'customerId' },
  'payment.paid': { templateSlug: 'payment_paid', customerFromPayload: 'customerId' },
  // queue.order_ready: customerId в payload нет — NotificationsService.send
  // резолвит его из тенантового заказа (vars.orderId → orders.customer_id).
  'queue.order_ready': { templateSlug: 'order_ready' },
  // K2: watchdog гео-молчания → пуш «связь с курьером потеряна» (slug общий
  // для курьера и клиента). customerId резолвится из vars.orderId: source=
  // 'active_order' несёт orderId; source='shift' (без заказа) — send пропускает
  // (курьер получает событие через /staff realtime).
  'courier.geo_lost': { templateSlug: 'delivery_geo_lost' },
};

type OutboxRow = typeof outboxEvents.$inferSelect;

interface QueuePosition {
  orderId: string;
  position: number;
  eta: number;
}

/**
 * Outbox-диспетчер: опрашивает outbox_events (undispatched-хвост) и
 * маршрутизирует события по получателям (таблица в docs/realtime.md):
 *
 *  - /staff (комната tenant:{id}) — полный payload всех тенантовых событий;
 *  - /client (комната order:{orderId}) — только проекции whitelist-полей
 *    заказов, на которые сокет подписан (order:subscribe + proof владения);
 *    queue.updated раскладывается fan-out'ом → order:queue_position;
 *  - /platform (комната platform) — глобальные события (tenantId IS NULL);
 *  - telegram: order.* → владельцы/клиент/курьер; storage.quota_warning →
 *    владельцы тенанта (фаза 5: квота хранилища ≥ 90%).
 *
 * Уведомления ставятся в BullMQ с jobId evt-{id} (дедупликация; ':' в jobId BullMQ запрещает).
 * Маркировка dispatchedAt — после успешной обработки (at-least-once).
 *
 * Гонки инстансов: весь драйн — в одной транзакции с pg_try_advisory_xact_lock(420001);
 * инстанс-конкурент пропускает проход. Ошибка события (T08, dead-letter):
 * attempts+1 + last_error; транзиентная ошибка (< OUTBOX_MAX_ATTEMPTS) — break-on-error
 * (остаток пачки ждёт следующего дренажа, порядок sequence сохраняется); попытка
 * исчерпана — status='dead', pino error, цикл продолжается: «ядовитое» событие
 * больше не останавливает outbox всей платформы (dead пропускается при выборке).
 */
@Injectable()
export class OutboxDispatcher implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxDispatcher.name);
  private timer: NodeJS.Timeout | null = null;
  private draining = false;

  constructor(
    private readonly clientGateway: ClientGateway,
    private readonly staffGateway: StaffGateway,
    private readonly platformGateway: PlatformGateway,
    // R1.2a: опционален только для прямых unit-инстанцирований диспетчера в тестах.
    @Optional() private readonly telegram?: TelegramService,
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
      // Одна транзакция = один advisory-lock (pg_advisory_xact_lock снимается
      // на commit/rollback). try-lock: если другой инстанс уже драйнит —
      // пропускаем этот проход без блокировки.
      await db.transaction(async (tx) => {
        const result = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(${OUTBOX_ADVISORY_LOCK}::bigint) AS locked`);
        const lockRows = (result as unknown as { rows: Array<{ locked: unknown }> }).rows;
        if (lockRows[0]?.locked !== true) return; // инстанс-конкурент драйнит сейчас

        const rows = await tx
          .select()
          .from(outboxEvents)
          .where(and(isNull(outboxEvents.dispatchedAt), eq(outboxEvents.status, 'pending')))
          .orderBy(asc(outboxEvents.sequence))
          .limit(BATCH_SIZE);

        const maxAttempts = configuration().OUTBOX_MAX_ATTEMPTS;
        for (const row of rows) {
          try {
            await this.handle(row);
            await tx.update(outboxEvents).set({ dispatchedAt: new Date() }).where(eq(outboxEvents.id, row.id));
          } catch (err) {
            // T08: учёт попыток; last_error — для разбора. Если handle() упал после
            // enqueue в BullMQ — jobId evt-{id} даст дедупликацию при повторной
            // обработке (at-least-once).
            const message = err instanceof Error ? err.message : String(err);
            const attempts = row.attempts + 1;
            if (attempts >= maxAttempts) {
              // Попытки исчерпаны → dead: событие пропускается, пачка продолжается
              // (trade-off порядка: dead пропускается, порядок для живых сохраняется).
              await tx
                .update(outboxEvents)
                .set({ attempts, lastError: message, status: 'dead' })
                .where(eq(outboxEvents.id, row.id));
              this.logger.error(
                `Outbox event dead after ${attempts} attempts (event ${row.id}, ${row.eventType}): ${message}`,
              );
              continue;
            }
            // Транзиентная ошибка: head-of-line блокировка сохранена — остаток пачки
            // ждёт следующего дренажа (гарантия порядка N перед N+1), повтор — на редрайне.
            await tx
              .update(outboxEvents)
              .set({ attempts, lastError: message })
              .where(eq(outboxEvents.id, row.id));
            this.logger.error(
              `Outbox dispatch failed (event ${row.id}, attempt ${attempts}/${maxAttempts}): ${message}`,
            );
            break;
          }
        }
      });
    } catch (err) {
      this.logger.error(`Outbox drain failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.draining = false;
    }
  }

  private async handle(row: OutboxRow): Promise<void> {
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    // Идентификатор заказа для /client: payload.orderId либо aggregateId (aggregateType=order).
    const orderId =
      typeof payload.orderId === 'string' && payload.orderId.length > 0
        ? payload.orderId
        : row.aggregateType === 'order'
          ? row.aggregateId
          : null;

    // Сокет-имя: 'order.created' → 'order:created' (полный payload — только /staff).
    const eventName = row.eventType.replace(/\./g, ':');

    if (row.tenantId) {
      // /staff: полный payload + sequence (курсор resync для фронтенда).
      this.staffGateway.emitToTenant(row.tenantId, eventName, { ...payload, sequence: row.sequence });

      if (row.eventType === 'queue.updated') {
        // Fan-out: на каждый элемент positions[] → order:queue_position.
        // НЕ зависит от orderId строки: очередь адресует заказы через positions.
        const positions = Array.isArray(payload.positions) ? (payload.positions as QueuePosition[]) : [];
        for (const position of positions) {
          if (position && typeof position.orderId === 'string') {
            this.clientGateway.emitToOrder(position.orderId, 'order:queue_position', {
              orderId: position.orderId,
              position: position.position,
              eta: position.eta,
              sequence: row.sequence,
            });
          }
        }
      } else if (orderId) {
        // /client: только проекции, только в комнаты подписанных заказов.
        const projected = projectClientEvent(row.eventType, payload);
        if (projected) {
          this.clientGateway.emitToOrder(orderId, projected.event, { ...projected.payload, sequence: row.sequence });
        }
      }
    } else {
      // tenant.* / subscription.* и прочие глобальные события → /platform.
      this.platformGateway.emitToPlatform(eventName, { ...payload, sequence: row.sequence });
    }

    // R2.1a: заказ завершён → начисление баллов (идемпотентно по order_id).
    if (row.eventType === 'order.status_changed' && row.tenantId && payload.to === 'COMPLETED' && orderId) {
      await accrueForCompletedOrder(row.tenantId, orderId);
    }

    // R1.5a: stub-процессор возврата: оплаченный заказ отменён → REFUNDED
    // (реальный шлюз возврата не подключён; at-least-once идемпотентен по статусу).
    if (row.eventType === 'refund.requested' && row.tenantId) {
      const paymentId = typeof payload.paymentId === 'string' ? payload.paymentId : null;
      if (paymentId) await processRefund(row.tenantId, paymentId);
    }

    // Задача уведомления (если тип события картирован).
    const mapping = NOTIFICATION_MAP[row.eventType];
    if (mapping && row.tenantId) {
      const customerId = typeof payload[mapping.customerFromPayload ?? ''] === 'string' ? String(payload[mapping.customerFromPayload ?? '']) : null;
      const job: NotificationJobData = {
        templateSlug: mapping.templateSlug,
        tenantId: row.tenantId,
        customerId,
        vars: payload,
      };
      // BullMQ запрещает ':' в jobId → формат evt-{id} (дедупликация повторного драйна).
      await enqueueNotification(job, `evt-${row.id}`);
    }

    // Фаза 3 «Файлы в облаке»: file.deleted → физическое удаление объекта из
    // провайдера хранилища (очередь file-cleanup). jobId evt-{id} дедуплицирует
    // повторный драйн; storage.delete идемпотентен (объект отсутствует = успех).
    // Ключ из payload (записан в той же транзакции, что и soft-delete строки).
    if (row.eventType === 'file.deleted' && row.tenantId) {
      const key = typeof payload.key === 'string' ? payload.key : null;
      if (key) await enqueueFileCleanup({ key, tenantId: row.tenantId }, `evt-${row.id}`);
    }

    // R1.2a: Telegram-процессор (order.created/status_changed): ошибка →
    // throw → событие остаётся undispatched и повторится на следующем драйн
    // (retry/backoff опроса); SENT-получатели идемпотентно пропускаются.
    if (this.telegram && row.tenantId && (row.eventType === 'order.created' || row.eventType === 'order.status_changed')) {
      await this.telegram.handleOrderEvent({
        eventType: row.eventType,
        eventId: String(row.id),
        tenantId: row.tenantId,
        payload,
      });
    }

    // Фаза 5: storage.quota_warning → telegram-предупреждение владельцам тенанта
    // (пересечение 90% квоты хранилища). Ошибка → break-on-error (повтор драйна);
    // идемпотентность отправки — notification_log(eventId, TELEGRAM, userId).
    if (this.telegram && row.tenantId && row.eventType === 'storage.quota_warning') {
      await this.telegram.notifyStorageQuotaWarning({
        eventId: String(row.id),
        tenantId: row.tenantId,
        payload,
      });
    }
  }
}