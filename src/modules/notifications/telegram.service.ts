/**
 * Telegram-канал (R1.2a): привязка аккаунта по подписанной ссылке и
 * уведомления о заказах владельцу/клиенту/курьеру через outbox-процессор.
 *
 * Без TELEGRAM_BOT_TOKEN канал no-op: link-эндпоинт отвечает 422, процессор
 * пишет в MockTransport (в CI сеть не дёргается). chatId наружу не отдаётся.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, isNotNull, isNull } from 'drizzle-orm';
import { db } from '../../database/connection';
import { configuration } from '../../config/configuration';
import { users } from '../../database/schema/public/users';
import { telegramLinkTokens } from '../../database/schema/public/telegram-link-tokens';
import { notificationLog } from '../../database/schema/public/notification-log';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { signLinkToken, verifyLinkToken, TELEGRAM_LINK_TTL_MS } from './telegram-link-token';
import { TELEGRAM_TRANSPORT, type TelegramTransport } from './channels/telegram.transport';
import { resolveOrderCustomerId } from './order-customer';
import { resolveTelegramTenantContacts } from './telegram-recipients';

const TELEGRAM_EVENTS = new Set(['order.created', 'order.status_changed']);

export interface TelegramLinkResult {
  url: string | null;
  linkToken: string;
  expiresAt: string;
}

export interface TelegramStatus {
  linked: boolean;
}

interface Recipient {
  userId: string;
  chatId: string;
}

/** Текст уведомления по событию заказа (чистая функция для unit-тестов). */
export function buildTelegramText(
  eventType: string,
  payload: Record<string, unknown>,
): string {
  const orderNumber =
    typeof payload.orderNumber === 'number'
      ? String(payload.orderNumber)
      : typeof payload.orderId === 'string'
        ? payload.orderId.slice(0, 8)
        : '—';
  if (eventType === 'order.status_changed') {
    const from = typeof payload.from === 'string' ? payload.from : '?';
    const to = typeof payload.to === 'string' ? payload.to : '?';
    return `Заказ №${orderNumber}: ${from} → ${to}`;
  }
  return `Новый заказ №${orderNumber}`;
}

@Injectable()
export class TelegramService {
  private readonly logger = new Logger(TelegramService.name);

  constructor(@Inject(TELEGRAM_TRANSPORT) private readonly transport: TelegramTransport) {}

  private secret(): string {
    return configuration().JWT_ACCESS_SECRET;
  }

  /** Выпуск подписанной ссылки привязки для СВОЕГО аккаунта (вызывающий — auth). */
  async createLinkToken(user: { id: string; role: string; tenantId: string | null }): Promise<TelegramLinkResult> {
    const cfg = configuration();
    if (!cfg.TELEGRAM_BOT_TOKEN) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Telegram-канал не настроен на сервере');
    }
    const jti = randomUUID();
    const { token, payload } = signLinkToken(
      { uid: user.id, tid: user.tenantId, role: user.role, jti },
      this.secret(),
      { ttlMs: TELEGRAM_LINK_TTL_MS },
    );
    const expiresAt = new Date(payload.exp);
    await db.insert(telegramLinkTokens).values({
      jti,
      userId: user.id,
      tenantId: user.tenantId,
      role: user.role,
      expiresAt,
    });
    return {
      url: cfg.TELEGRAM_BOT_USERNAME ? `https://t.me/${cfg.TELEGRAM_BOT_USERNAME}?start=${token}` : null,
      linkToken: token,
      expiresAt: expiresAt.toISOString(),
    };
  }

  /** Статус привязки СВОЕГО аккаунта (chatId не отдаём). */
  async status(userId: string): Promise<TelegramStatus> {
    const [row] = await db
      .select({ telegramChatId: users.telegramChatId })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return { linked: row?.telegramChatId != null };
  }

  /** Отвязка своего аккаунта. */
  async unlink(userId: string): Promise<void> {
    await db.update(users).set({ telegramChatId: null, updatedAt: new Date() }).where(eq(users.id, userId));
  }

  /** R1.2b: прямая отправка текста (OTP-коды) через существующий транспорт. */
  async sendDirectText(chatId: string, text: string): Promise<{ messageId?: string }> {
    return this.transport.send(chatId, text);
  }

  /**
   * Фаза 5: платформенный алерт (например, низкий баланс облачного биллинга)
   * — всем привязанным SUPER_ADMIN. notification_log НЕ пишется: tenantId
   * колонка NOT NULL (FK на тенантов), платформенным алертам тенанта нет.
   * Идемпотентность обеспечивает расписание repeat-джобы (не чаще раза в день).
   * Возвращает число отправленных; ошибки канала — warn в лог (алерт не критичен).
   */
  async sendPlatformAlert(text: string): Promise<number> {
    const admins = await db
      .select({ id: users.id, telegramChatId: users.telegramChatId })
      .from(users)
      .where(and(eq(users.role, 'SUPER_ADMIN'), eq(users.isActive, true), isNotNull(users.telegramChatId)));
    let sent = 0;
    for (const admin of admins) {
      if (!admin.telegramChatId) continue;
      try {
        await this.transport.send(admin.telegramChatId, text);
        sent += 1;
      } catch (err) {
        this.logger.warn(`Telegram platform alert failed (user ${admin.id}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (admins.length === 0) {
      this.logger.warn('Платформенный алерт: ни один SUPER_ADMIN не привязан к Telegram');
    }
    return sent;
  }

  /**
   * Фаза 5: outbox-процессор storage.quota_warning → TENANT_OWNER тенанта
   * (привязанный telegram). Идемпотентность — notification_log
   * (eventId, TELEGRAM, userId): SENT пропускаем, FAILED повторяем при редрайве.
   */
  async notifyStorageQuotaWarning(input: {
    eventId: string;
    tenantId: string;
    payload: Record<string, unknown>;
  }): Promise<{ sent: number; skipped: boolean }> {
    const owners = await db
      .select({ id: users.id, telegramChatId: users.telegramChatId })
      .from(users)
      .where(
        and(
          eq(users.tenantId, input.tenantId),
          eq(users.role, 'TENANT_OWNER'),
          eq(users.isActive, true),
          isNotNull(users.telegramChatId),
        ),
      );
    const recipients: Recipient[] = [];
    for (const owner of owners) {
      if (owner.telegramChatId) recipients.push({ userId: owner.id, chatId: owner.telegramChatId });
    }
    if (recipients.length === 0) return { sent: 0, skipped: true };

    const percent = typeof input.payload.percent === 'number' ? input.payload.percent : 90;
    const usedMb = typeof input.payload.usedBytes === 'number' ? Math.round(input.payload.usedBytes / (1024 * 1024)) : 0;
    const maxMb = typeof input.payload.maxBytes === 'number' ? Math.round(input.payload.maxBytes / (1024 * 1024)) : 0;
    const text = `Хранилище точки заполнено на ${percent}% (${usedMb} МБ из ${maxMb} МБ). Удалите лишние файлы или расширьте лимит.`;

    let failures = 0;
    for (const recipient of recipients) {
      const outcome = await this.sendToRecipient(
        { eventType: 'storage.quota_warning', eventId: input.eventId, tenantId: input.tenantId },
        recipient,
        text,
      );
      if (outcome === 'failed') failures += 1;
    }
    if (failures > 0) {
      throw new Error(`Telegram: не отправлено ${failures} из ${recipients.length} (event ${input.eventId})`);
    }
    return { sent: recipients.length, skipped: false };
  }

  /**
   * /start из бота: проверить подпись/TTL и одноразовость (атомарный consume),
   * затем сохранить chatId пользователю из payload.
   */
  async consumeLinkToken(token: string, chatId: string): Promise<{ userId: string; role: string }> {
    const payload = verifyLinkToken(token, this.secret());
    const now = new Date();
    const consumed = await db
      .update(telegramLinkTokens)
      .set({ consumedAt: now })
      .where(
        and(
          eq(telegramLinkTokens.jti, payload.jti),
          isNull(telegramLinkTokens.consumedAt),
          gt(telegramLinkTokens.expiresAt, now),
        ),
      )
      .returning({ id: telegramLinkTokens.id });
    if (consumed.length === 0) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Ссылка привязки недействительна или истекла');
    }
    await db
      .update(users)
      .set({ telegramChatId: chatId, updatedAt: now })
      .where(eq(users.id, payload.uid));
    return { userId: payload.uid, role: payload.role };
  }

  /**
   * Outbox-процессор: order.created/order.status_changed → владельцы тенанта,
   * клиент заказа и его курьер (если telegram привязан). Идемпотентность —
   * notification_log(event_id, channel): SENT пропускаем, FAILED повторяем
   * при редрайне диспетчера (брошенный фейл возвращает событие в очередь).
   */
  async handleOrderEvent(input: {
    eventType: string;
    eventId: string;
    tenantId: string;
    payload: Record<string, unknown>;
  }): Promise<{ sent: number; skipped: boolean }> {
    if (!TELEGRAM_EVENTS.has(input.eventType)) return { sent: 0, skipped: true };
    const recipients = await this.resolveRecipients(input.tenantId, input.payload);
    if (recipients.length === 0) return { sent: 0, skipped: true };
    const text = buildTelegramText(input.eventType, input.payload);
    let failures = 0;
    for (const recipient of recipients) {
      const outcome = await this.sendToRecipient(input, recipient, text);
      if (outcome === 'failed') failures += 1;
    }
    if (failures > 0) {
      throw new Error(`Telegram: не отправлено ${failures} из ${recipients.length} (event ${input.eventId})`);
    }
    return { sent: recipients.length, skipped: false };
  }

  private async sendToRecipient(
    input: { eventType: string; eventId: string; tenantId: string },
    recipient: Recipient,
    text: string,
  ): Promise<'sent' | 'failed' | 'skipped'> {
    const existing = await db
      .select({ id: notificationLog.id, status: notificationLog.status })
      .from(notificationLog)
      .where(
        and(
          eq(notificationLog.eventId, input.eventId),
          eq(notificationLog.channel, 'TELEGRAM'),
          eq(notificationLog.userId, recipient.userId),
        ),
      )
      .limit(1);
    if (existing[0]?.status === 'SENT') return 'skipped';

    let logId = existing[0]?.id;
    if (!logId) {
      try {
        const [row] = await db
          .insert(notificationLog)
          .values({
            tenantId: input.tenantId,
            userId: recipient.userId,
            templateSlug: `telegram:${input.eventType}`,
            channel: 'TELEGRAM',
            eventId: input.eventId,
            status: 'QUEUED',
          })
          .returning({ id: notificationLog.id });
        logId = row?.id;
      } catch (err) {
        // Гонка редрайна: уникальный (event_id, channel) уже есть — повторяем выборку.
        if ((err as { code?: string }).code === '23505') return 'skipped';
        throw err;
      }
    }
    if (!logId) return 'skipped';

    try {
      const result = await this.transport.send(recipient.chatId, text);
      await db
        .update(notificationLog)
        .set({ status: 'SENT', sentAt: new Date(), providerMessageId: result.messageId ?? null, error: null })
        .where(eq(notificationLog.id, logId));
      return 'sent';
    } catch (err) {
      await db
        .update(notificationLog)
        .set({ status: 'FAILED', error: err instanceof Error ? err.message : String(err) })
        .where(eq(notificationLog.id, logId));
      this.logger.warn(`Telegram send failed (user ${recipient.userId}): ${err instanceof Error ? err.message : String(err)}`);
      return 'failed';
    }
  }

  private async resolveRecipients(
    tenantId: string,
    payload: Record<string, unknown>,
  ): Promise<Recipient[]> {
    const byUser = new Map<string, Recipient>();
    const add = (userId: string | null | undefined, chatId: string | null | undefined) => {
      if (userId && chatId) byUser.set(userId, { userId, chatId });
    };

    // Владельцы тенанта (все с привязанным telegram).
    const owners = await db
      .select({ id: users.id, telegramChatId: users.telegramChatId })
      .from(users)
      .where(
        and(
          eq(users.tenantId, tenantId),
          eq(users.role, 'TENANT_OWNER'),
          eq(users.isActive, true),
          isNotNull(users.telegramChatId),
        ),
      )
      .orderBy(desc(users.createdAt));
    for (const owner of owners) add(owner.id, owner.telegramChatId);

    const orderIdRaw = typeof payload.orderId === 'string' ? payload.orderId : null;
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const orderId = orderIdRaw && UUID_RE.test(orderIdRaw) ? orderIdRaw : null;

    // Клиент заказа: tenant-customer (payload.customerId или резолв из заказа) → users по телефону/email.
    let tenantCustomerId =
      typeof payload.customerId === 'string' && UUID_RE.test(payload.customerId) ? payload.customerId : null;
    if (!tenantCustomerId && orderId) {
      tenantCustomerId = await resolveOrderCustomerId(tenantId, orderId);
    }
    // Клиент + курьер заказа — тенантовый резолв вынесен в telegram-recipients.ts
    // (арх-правило 5: этот файл работает с публичным соединением).
    const contacts = await resolveTelegramTenantContacts(tenantId, { tenantCustomerId, orderId });
    const contact = contacts.customerContact;
    if (contact) {
      let found: Array<{ id: string; telegramChatId: string | null }> = [];
      if (contact.phone) {
        found = await db
          .select({ id: users.id, telegramChatId: users.telegramChatId })
          .from(users)
          .where(and(eq(users.phone, contact.phone), isNotNull(users.telegramChatId)))
          .limit(1);
      }
      if (found.length === 0 && contact.email) {
        found = await db
          .select({ id: users.id, telegramChatId: users.telegramChatId })
          .from(users)
          .where(and(eq(users.email, contact.email), isNotNull(users.telegramChatId)))
          .limit(1);
      }
      if (found[0]) add(found[0].id, found[0].telegramChatId);
    }

    if (contacts.courierUserId) {
      const [user] = await db
        .select({ id: users.id, telegramChatId: users.telegramChatId })
        .from(users)
        .where(and(eq(users.id, contacts.courierUserId), isNotNull(users.telegramChatId)))
        .limit(1);
      if (user) add(user.id, user.telegramChatId);
    }

    return [...byUser.values()];
  }
}
