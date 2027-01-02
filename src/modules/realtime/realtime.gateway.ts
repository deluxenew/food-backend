import { Logger } from '@nestjs/common';
import type { OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit } from '@nestjs/websockets';
import { JwtService } from '@nestjs/jwt';
import type { Namespace, Server, Socket } from 'socket.io';
import { WebSocketServer } from '@nestjs/websockets';
import { and, asc, eq, gt, type SQL } from 'drizzle-orm';
import { createAdapter } from '@socket.io/redis-adapter';
import { db } from '../../database/connection';
import { redis, redisSubscriber } from '../../database/redis';
import { outboxEvents } from '../../database/schema/public/outbox-events';
import { tenants } from '../../database/schema/public/tenants';
import { ConnectionRegistry } from './connection-registry';
import { HeartbeatMonitor } from './heartbeat';

/** Интервал heartbeat-пинга, дедлайн ack на пинг (L1) и лимит пропусков. */
const HEARTBEAT_INTERVAL_MS = 15_000;
const HEARTBEAT_ACK_TIMEOUT_MS = 5_000;
const MAX_MISSED_ACKS = 2;

/** Лимит событий при sync:resume. */
const RESUME_LIMIT = 200;

export interface AuthenticatedContext {
  tenantId: string | null;
  role: string | null;
  userId: string | null;
  /**
   * Email из access-JWT (L2): доказательство владения заказом для /client —
   * карточка клиента тенанта с этим email (email платформы уникален).
   * Гостевой handshake — null.
   */
  email: string | null;
  /**
   * A3: claim emailVerified из access-JWT (аккаунт С паролем). Email-proof
   * владения заказом срабатывает только при true: passwordless-гость не
   * доказывает владение email'ом (его аккаунт мог создан по чужому телефону).
   * Гостевой handshake и старые токены без claim — false.
   */
  emailVerified: boolean;
  /**
   * /client: заказ из handshake.auth (гость с orderToken), владение проверено.
   * Сокет подписывается на order:{orderId} при подключении.
   */
  orderId: string | null;
}

/** Строка ответа sync:events (сырой outbox-вид; /client проецирует). */
export interface ResumeEvent {
  sequence: number;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: unknown;
  createdAt: string;
}

/**
 * Ready-gate: контекст аутентификации становится доступен обработчикам
 * только после завершения authenticate(). Обработчики namespace
 * (order:subscribe, sync:resume) регистрируются СИНХРОННО в начале
 * handleConnection — клиентское событие может прийти до завершения
 * аутентификации (CONNECT-ack сервер шлёт раньше, чем handleConnection
 * отработает). Обработчик ждёт гейт и читает auth из него; при провале
 * auth (null) завершается рано — сокет всё равно отключается.
 */
interface ReadyGate {
  readonly done: Promise<AuthenticatedContext | null>;
  finish(auth: AuthenticatedContext | null): void;
}

/**
 * Базовый gateway: heartbeat (hb:ping/hb:ack, дедлайн ack на пинг,
 * 2 пропуска дедлайна → disconnect) и sync:resume по sequence из outbox.
 * Аутентификация, комнаты и scope
 * resume определяются в гейтвеях-наследниках через хуки.
 */
export abstract class RealtimeGatewayBase implements OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit {
  protected readonly logger = new Logger(RealtimeGatewayBase.name);

  @WebSocketServer()
  server!: Server;

  constructor(
    protected readonly registry: ConnectionRegistry,
    protected readonly jwt: JwtService,
  ) {}

  /** Аутентификация handshake; null → отклонить соединение. */
  protected abstract authenticate(socket: Socket): Promise<AuthenticatedContext | null>;

  /**
   * Redis-адаптер ставится один раз на корневой Server. WeakSet по серверу —
   * устойчив к нескольким app-инстансам (e2e поднимает по одному на файл).
   */
  private static configuredServers = new WeakSet<object>();

  afterInit(server: Server | Namespace): void {
    // Гейтвей с namespace получает Namespace, а не корневой Server:
    // метод adapter() есть только у корневого Server, но у Namespace
    // есть ссылка на него (this.server). Адаптер ставится на корень.
    const root =
      typeof (server as Server).adapter === 'function' ? (server as Server) : (server as Namespace).server;
    if (RealtimeGatewayBase.configuredServers.has(root)) return;
    RealtimeGatewayBase.configuredServers.add(root);
    // Отдельный publisher: адаптеру нужен собственный connection.
    const publisher = redis.duplicate();
    root.adapter(createAdapter(publisher, redisSubscriber));
    this.logger.log('Socket.io Redis-адаптер подключён');
  }

  async handleConnection(socket: Socket): Promise<void> {
    // Синхронная стадия: ready-gate + прикладные обработчики. Регистрируются
    // до первого await — клиентские события не теряются (гонка: событие
    // приходит раньше, чем завершится authenticate/joinRooms).
    const gate = this.createReadyGate();
    socket.data.readyGate = gate;
    socket.data.subscribedOrderIds = new Set<string>();
    this.registerResume(socket);
    this.registerExtraHandlers(socket);

    let auth: AuthenticatedContext | null;
    try {
      auth = await this.authenticate(socket);
    } catch (err) {
      // Ошибка БД/инфраструктуры при аутентификации — не unhandled rejection.
      this.logger.error(`Аутентификация упала: ${err instanceof Error ? err.message : String(err)}`);
      gate.finish(null);
      socket.emit('error:internal', { message: 'Внутренняя ошибка при аутентификации' });
      socket.disconnect(true);
      return;
    }
    if (!auth) {
      gate.finish(null);
      socket.emit('error:auth', { message: 'Не авторизован' });
      socket.disconnect(true);
      return;
    }

    this.registry.register({
      socketId: socket.id,
      namespace: socket.nsp.name,
      tenantId: auth.tenantId,
      role: auth.role,
      userId: auth.userId,
      connectedAt: new Date(),
      heartbeat: null, // монитор стартовает после joinRooms — см. startHeartbeat
    });

    await this.joinRooms(socket, auth);
    this.startHeartbeat(socket);
    gate.finish(auth);
  }

  private createReadyGate(): ReadyGate {
    let finish!: (auth: AuthenticatedContext | null) => void;
    const done = new Promise<AuthenticatedContext | null>((resolve) => {
      finish = resolve;
    });
    return { done, finish };
  }

  /** Контекст аутентификации из ready-gate (null — auth не completed/провален). */
  protected async awaitReady(socket: Socket): Promise<AuthenticatedContext | null> {
    const gate = socket.data.readyGate as ReadyGate | undefined;
    return gate ? gate.done : null;
  }

  /**
   * Комнаты при подключении. База: tenant + user (/staff, /platform).
   * /client переопределяет: комната tenant:{id} ЗАПРЕЩЕНА (гость не видит
   * все заказы точки), только user:{userId} и order-комнаты по владению.
   */
  protected async joinRooms(socket: Socket, auth: AuthenticatedContext): Promise<void> {
    if (auth.tenantId) {
      await socket.join(`tenant:${auth.tenantId}`);
    }
    if (auth.userId) {
      await socket.join(`user:${auth.userId}`);
    }
  }

  /**
   * T11: ACTIVE-статус тенанта (public.tenants). Персонал приостановленной/
   * закрытой точки не подключается к /staff — зеркало проверки тенанта,
   * которую делает /client (loadActiveTenantById/BySlug).
   */
  protected async loadActiveTenant(tenantId: string): Promise<{ id: string } | null> {
    const [tenant] = await db
      .select({ id: tenants.id, status: tenants.status })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);
    return tenant && tenant.status === 'ACTIVE' ? tenant : null;
  }

  /**
   * Хук для прикладных обработчиков namespace (order:subscribe у /client).
   * Вызывается СИНХРОННО до аутентификации; обработчики сами ждут ready-gate
   * через awaitReady(socket).
   */
  protected registerExtraHandlers(_socket: Socket): void {
    // По умолчанию — нет дополнительных обработчиков.
  }

  handleDisconnect(socket: Socket): void {
    this.registry.unregister(socket.id);
  }

  /** Рассылка событиям тенанта (используется outbox-диспетчером; /staff). */
  emitToTenant(tenantId: string, event: string, payload: unknown): void {
    this.server.to(`tenant:${tenantId}`).emit(event, payload);
  }

  /** Рассылка подписчикам конкретного заказа (комнаты order:{orderId} в /client). */
  emitToOrder(orderId: string, event: string, payload: unknown): void {
    this.server.to(`order:${orderId}`).emit(event, payload);
  }

  /** Рассылка платформенным админам. */
  emitToPlatform(event: string, payload: unknown): void {
    this.server.to('platform').emit(event, payload);
  }

  /**
   * Heartbeat (P3 + L1): сервер шлёт hb:ping { seq, t}; на каждый пинг —
   * дедлайн ack (HEARTBEAT_ACK_TIMEOUT_MS). Счётчик пропусков и seq живут в
   * HeartbeatMonitor (юнит-тесты на fake timers); состояние
   * (lastPingAt/lastAckAt/missedAcks) — в реестре.
   * MAX_MISSED_ACKS дедлайнов подряд без ack → error:heartbeat + disconnect.
   */
  private startHeartbeat(socket: Socket): void {
    const monitor = new HeartbeatMonitor(
      { intervalMs: HEARTBEAT_INTERVAL_MS, ackTimeoutMs: HEARTBEAT_ACK_TIMEOUT_MS, maxMissedAcks: MAX_MISSED_ACKS },
      {
        emitPing: (payload) => socket.emit('hb:ping', payload),
        onKicked: () => {
          socket.emit('error:heartbeat', { message: 'Нет ответа на heartbeat' });
          socket.disconnect(true);
        },
        onStateChange: (state) => this.registry.updateHeartbeat(socket.id, state),
      },
    );
    monitor.start();

    socket.on('hb:ack', (ack: { seq?: unknown }) => {
      monitor.onAck(ack?.seq);
    });
    socket.on('disconnect', () => monitor.stop());
  }

  /**
   * Scope-фильтр sync:resume (переопределяемый; может быть async — S8:
   * /staff COURIER резолвит свои доставки через БД):
   *  - /staff (OWNER/MANAGER/STAFF), /platform: eq(tenantId) — все события тенанта;
   *  - /client: только свои подписанные заказы;
   *  - /staff COURIER: только свои назначения (см. StaffGateway);
   *  - null — пустой scope, в БД не ходим (см. registerResume);
   *  - undefined — без тенантового фильтра (не должно случаться: auth всегда с tenantId либо null-scope).
   */
  protected buildResumeCondition(
    _socket: Socket,
    _auth: AuthenticatedContext,
  ): SQL | null | undefined | Promise<SQL | null | undefined> {
    if (_auth.tenantId) return eq(outboxEvents.tenantId, _auth.tenantId);
    return undefined;
  }

  /** Вид строки в ответе sync:events (сырой payload; /client проецирует). */
  protected mapResumeRows(rows: (typeof outboxEvents.$inferSelect)[]): ResumeEvent[] {
    return rows.map((r) => ({
      sequence: r.sequence,
      eventType: r.eventType,
      aggregateType: r.aggregateType,
      aggregateId: r.aggregateId,
      payload: r.payload,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  /**
   * sync:resume — клиент сообщает последний виденный sequence,
   * сервер отдаёт события в scope соединения (лимит RESUME_LIMIT).
   * Курсор: клиент повторяет запрос с последним sequence.
   */
  private registerResume(socket: Socket): void {
    socket.on('sync:resume', async (input: { sequence?: number }) => {
      try {
        const auth = await this.awaitReady(socket);
        if (!auth) return; // auth не completed/провален — сокет отключается, молча игнорируем
        const after = typeof input?.sequence === 'number' ? input.sequence : 0;
        const condition = await this.buildResumeCondition(socket, auth);
        if (condition === null) {
          // Пустой scope (например, клиент без подписок) — не ходим в БД.
          socket.emit('sync:events', { events: [] });
          return;
        }
        const conditions = [gt(outboxEvents.sequence, after)];
        if (condition) conditions.push(condition);
        const rows = await db
          .select()
          .from(outboxEvents)
          .where(and(...conditions))
          .orderBy(asc(outboxEvents.sequence))
          .limit(RESUME_LIMIT);
        socket.emit('sync:events', { events: this.mapResumeRows(rows) });
      } catch (err) {
        this.logger.error(`sync:resume failed: ${err instanceof Error ? err.message : String(err)}`);
        socket.emit('error:sync', { message: 'Не удалось восстановить состояние' });
      }
    });
  }
}