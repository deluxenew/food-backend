import { WebSocketGateway } from '@nestjs/websockets';
import type { Socket } from 'socket.io';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../../database/connection';
import { tenants } from '../../database/schema/public/tenants';
import { RealtimeGatewayBase, type AuthenticatedContext, type ResumeEvent } from './realtime.gateway';
import { JWT_VERIFY_OPTIONS } from '../../common/auth/jwt-options';
import { ConnectionRegistry } from './connection-registry';
import { OrderAccessService } from './order-access.service';
import { projectClientEvent, type ClientProjectedEvent } from './client-event-projector';
import { JwtService } from '@nestjs/jwt';
import type { JwtPayloadShape } from '../../common/decorators/public.decorator';
import { outboxEvents } from '../../database/schema/public/outbox-events';

interface ClientHandshakeAuth {
  token?: string;
  tenantSlug?: string;
  orderId?: string;
  orderToken?: string;
}

interface AckCallback {
  (response: { ok: boolean; code?: string }): void;
}

/**
 * Namespace /client — витрина (гости и авторизованные клиенты).
 *
 * Безопасность (P0): комната tenant:{id} здесь ЗАПРЕЩЕНА — гость по одному
 * tenantSlug не получает события чужих заказов. Подписка на заказ возможна
 * только с доказательством владения (orderToken из ответа создания или
 * CUSTOMER-JWT: email пользователя ↔ карточка клиента заказа, L2; email-proof
 * — только для аккаунтов с паролем, claim emailVerified, A3).
 * События — только проекции (whitelist).
 */
@WebSocketGateway({ namespace: '/client' })
export class ClientGateway extends RealtimeGatewayBase {
  constructor(
    registry: ConnectionRegistry,
    jwt: JwtService,
    private readonly orderAccess: OrderAccessService,
  ) {
    super(registry, jwt);
  }

  protected async authenticate(socket: Socket): Promise<AuthenticatedContext | null> {
    const auth = (socket.handshake.auth ?? {}) as ClientHandshakeAuth;

    // Вариант 1: access-JWT — ТОЛЬКО роль CUSTOMER. Персонал → /staff.
    if (typeof auth.token === 'string' && auth.token.length > 0) {
      try {
        const payload = this.jwt.verify<JwtPayloadShape>(auth.token, JWT_VERIFY_OPTIONS);
        if (payload.role !== 'CUSTOMER') {
          this.logger.debug(`Отказ /client: role=${payload.role} — персонал используйте /staff`);
          return null;
        }
        if (!payload.tenantId) return null;
        // Тенант обязан быть ACTIVE (public.tenants).
        const tenant = await this.loadActiveTenantById(payload.tenantId);
        if (!tenant) return null;
        return {
          tenantId: tenant.id,
          role: 'CUSTOMER',
          userId: payload.sub,
          email: payload.email ?? null,
          emailVerified: payload.emailVerified === true, // A3: только парольные аккаунты
          orderId: null,
        };
      } catch {
        this.logger.debug('Невалидный JWT в handshake /client');
        return null;
      }
    }

    // Вариант 2: гость — tenantSlug обязателен, тенант ACTIVE.
    const slug = typeof auth.tenantSlug === 'string' ? auth.tenantSlug : '';
    if (!slug) return null;
    const tenant = await this.loadActiveTenantBySlug(slug);
    if (!tenant) return null;

    // orderId + orderToken → проверяем владение; при успехе подписка на заказ
    // произойдёт в joinRooms. Гость без orderId/orderToken подключается, но
    // НЕ входит ни в какие комнаты (подписка позже — order:subscribe).
    let orderId: string | null = null;
    const handshakeOrderId = typeof auth.orderId === 'string' ? auth.orderId : '';
    const handshakeToken = typeof auth.orderToken === 'string' ? auth.orderToken : '';
    if (handshakeOrderId && handshakeToken) {
      const ok = await this.orderAccess.verifyOrderAccess(tenant.id, handshakeOrderId, { orderToken: handshakeToken });
      if (ok) {
        orderId = handshakeOrderId;
      } else {
        this.logger.debug('Отказ order-входа /client: невалидный orderToken');
      }
    }

    return { tenantId: tenant.id, role: null, userId: null, email: null, emailVerified: false, orderId };
  }

  /**
   * Комнаты /client: НИКОГДА tenant:{id}. Только user:{userId} (CUSTOMER)
   * и order:{orderId} при доказанном владении.
   */
  protected override async joinRooms(socket: Socket, auth: AuthenticatedContext): Promise<void> {
    if (auth.userId) {
      await socket.join(`user:${auth.userId}`);
    }
    if (auth.orderId) {
      await socket.join(`order:${auth.orderId}`);
      socket.data.subscribedOrderIds.add(auth.orderId);
    }
  }

  /**
   * order:subscribe/unsubscribe — прикладная подписка на заказ. Обработчики
   * регистрируются синхронно (до первого await в handleConnection);
   * order:subscribe ждёт ready-gate — auth может ещё не завершиться.
   */
  protected override registerExtraHandlers(socket: Socket): void {
    socket.on('order:subscribe', async (input: { orderId?: string; token?: string }, ack?: AckCallback) => {
      try {
        const auth = await this.awaitReady(socket);
        if (!auth) {
          // Auth не completed/провален — сокет отключается; отказ на всякий случай.
          ack?.({ ok: false, code: 'FORBIDDEN' });
          return;
        }
        const orderId = typeof input?.orderId === 'string' ? input.orderId : '';
        const token = typeof input?.token === 'string' ? input.token : '';
        // L2: нужно orderId + ЛИБО гостевой token ЛИБО CUSTOMER-JWT (auth.userId
        // и email приходят из handshake). Ни одного доказательства → FORBIDDEN.
        // A3: email-proof внутри verifyOrderAccess — только при emailVerified
        // (парольный аккаунт); passwordless-гость проходит лишь по orderToken.
        if (!orderId || (!token && !auth.userId) || !auth.tenantId) {
          ack?.({ ok: false, code: 'FORBIDDEN' });
          return;
        }
        const ok = await this.orderAccess.verifyOrderAccess(auth.tenantId, orderId, {
          customerUserId: auth.userId ?? undefined,
          customerEmail: auth.email ?? undefined,
          emailVerified: auth.emailVerified, // A3: email-proof только для парольных аккаунтов
          orderToken: token || undefined,
        });
        if (!ok) {
          // Комнату не создаём — отказ.
          ack?.({ ok: false, code: 'FORBIDDEN' });
          return;
        }
        await socket.join(`order:${orderId}`);
        socket.data.subscribedOrderIds.add(orderId);
        ack?.({ ok: true });
      } catch {
        ack?.({ ok: false, code: 'FORBIDDEN' });
      }
    });

    socket.on('order:unsubscribe', (input: { orderId?: string }) => {
      const orderId = typeof input?.orderId === 'string' ? input.orderId : '';
      if (!orderId) return;
      void socket.leave(`order:${orderId}`);
      socket.data.subscribedOrderIds.delete(orderId);
    });
  }

  /**
   * Scope sync:resume у /client: только заказы, на которые сокет подписан.
   * Пустой Set → null (не ходить в БД, вернуть пустой список).
   */
  protected override buildResumeCondition(socket: Socket, _auth: AuthenticatedContext) {
    const ids: Set<string> = socket.data.subscribedOrderIds ?? new Set();
    if (ids.size === 0) return null;
    return and(eq(outboxEvents.aggregateType, 'order'), inArray(outboxEvents.aggregateId, [...ids]));
  }

  /**
   * sync:events для /client — только проекции (whitelist-поля),
   * сырые payload наружу не отдаём; неизвестные типы отбрасываются.
   */
  protected override mapResumeRows(rows: (typeof outboxEvents.$inferSelect)[]): ResumeEvent[] {
    const events: ResumeEvent[] = [];
    for (const row of rows) {
      const projected: ClientProjectedEvent | null = projectClientEvent(row.eventType, (row.payload ?? {}) as Record<string, unknown>);
      if (!projected) continue;
      events.push({
        sequence: row.sequence,
        eventType: row.eventType,
        aggregateType: row.aggregateType,
        aggregateId: row.aggregateId,
        payload: projected.payload,
        createdAt: row.createdAt.toISOString(),
      });
    }
    return events;
  }

  private async loadActiveTenantById(tenantId: string): Promise<{ id: string } | null> {
    const [tenant] = await db
      .select({ id: tenants.id, status: tenants.status })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);
    return tenant && tenant.status === 'ACTIVE' ? tenant : null;
  }

  private async loadActiveTenantBySlug(slug: string): Promise<{ id: string } | null> {
    const [tenant] = await db
      .select({ id: tenants.id, status: tenants.status })
      .from(tenants)
      .where(eq(tenants.slug, slug))
      .limit(1);
    return tenant && tenant.status === 'ACTIVE' ? tenant : null;
  }
}