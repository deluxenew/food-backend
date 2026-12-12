import { Logger } from '@nestjs/common';
import type { OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit } from '@nestjs/websockets';
import { JwtService } from '@nestjs/jwt';
import type { Namespace, Server, Socket } from 'socket.io';
import { WebSocketServer } from '@nestjs/websockets';
import { and, asc, eq, gt } from 'drizzle-orm';
import { createAdapter } from '@socket.io/redis-adapter';
import { db } from '../../database/connection';
import { redis, redisSubscriber } from '../../database/redis';
import { outboxEvents } from '../../database/schema/public/outbox-events';
import { ConnectionRegistry } from './connection-registry';

/** Интервал heartbeat-пинга и лимит пропущенных ack до отключения. */
const HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_MISSED_ACKS = 2;

/** Лимит событий при sync:resume. */
const RESUME_LIMIT = 200;

export interface AuthenticatedContext {
  tenantId: string | null;
  role: string | null;
  userId: string | null;
}

/**
 * Базовый gateway: heartbeat (hb:ping/hb:ack, 2 пропуска → disconnect)
 * и sync:resume по sequence из outbox. Аутентификация и namespace
 * определяются в конкретном гейтвее-наследнике.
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

  /** Инициализация: Redis-адаптер ставится один раз (все namespace делят один Server). */
  private static adapterConfigured = false;

  afterInit(server: Server | Namespace): void {
    if (RealtimeGatewayBase.adapterConfigured) return;
    RealtimeGatewayBase.adapterConfigured = true;
    // Гейтвей с namespace получает Namespace, а не корневой Server:
    // метод adapter() есть только у корневого Server, но у Namespace
    // есть ссылка на него (this.server). Адаптер ставится на корень.
    const root =
      typeof (server as Server).adapter === 'function' ? (server as Server) : (server as Namespace).server;
    // Отдельный publisher: адаптеру нужен собственный connection.
    const publisher = redis.duplicate();
    root.adapter(createAdapter(publisher, redisSubscriber));
    this.logger.log('Socket.io Redis-адаптер подключён');
  }

  async handleConnection(socket: Socket): Promise<void> {
    const auth = await this.authenticate(socket);
    if (!auth) {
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
    });

    if (auth.tenantId) {
      await socket.join(`tenant:${auth.tenantId}`);
    }
    if (auth.userId) {
      await socket.join(`user:${auth.userId}`);
    }

    this.startHeartbeat(socket);
    this.registerResume(socket, auth.tenantId);
  }

  handleDisconnect(socket: Socket): void {
    this.registry.unregister(socket.id);
  }

  /** Рассылка событиям тенанта (используется outbox-диспетчером). */
  emitToTenant(tenantId: string, event: string, payload: unknown): void {
    this.server.to(`tenant:${tenantId}`).emit(event, payload);
  }

  /** Рассылка платформенным админам. */
  emitToPlatform(event: string, payload: unknown): void {
    this.server.to('platform').emit(event, payload);
  }

  /**
   * Heartbeat: сервер шлёт hb:ping, клиент обязан ответить hb:ack.
   * MAX_MISSED_ACKS подряд без ack → принудительное отключение.
   */
  private startHeartbeat(socket: Socket): void {
    let missed = 0;
    const interval = setInterval(() => {
      if (missed >= MAX_MISSED_ACKS) {
        clearInterval(interval);
        socket.emit('error:heartbeat', { message: 'Нет ответа на heartbeat' });
        socket.disconnect(true);
        return;
      }
      missed += 1;
      socket.emit('hb:ping', { t: Date.now() });
    }, HEARTBEAT_INTERVAL_MS);

    socket.on('hb:ack', () => {
      missed = 0;
    });
    socket.on('disconnect', () => clearInterval(interval));
  }

  /**
   * sync:resume — клиент сообщает последний виденный sequence,
   * сервер отдаёт все события тенанта после него (из outbox).
   */
  private registerResume(socket: Socket, tenantId: string | null): void {
    socket.on('sync:resume', async (input: { sequence?: number }) => {
      try {
        const after = typeof input?.sequence === 'number' ? input.sequence : 0;
        const conditions = [gt(outboxEvents.sequence, after)];
        if (tenantId) conditions.push(eq(outboxEvents.tenantId, tenantId));
        const rows = await db
          .select()
          .from(outboxEvents)
          .where(and(...conditions))
          .orderBy(asc(outboxEvents.sequence))
          .limit(RESUME_LIMIT);
        socket.emit('sync:events', {
          events: rows.map((r) => ({
            sequence: r.sequence,
            eventType: r.eventType,
            aggregateType: r.aggregateType,
            aggregateId: r.aggregateId,
            payload: r.payload,
            createdAt: r.createdAt.toISOString(),
          })),
        });
      } catch (err) {
        this.logger.error(`sync:resume failed: ${err instanceof Error ? err.message : String(err)}`);
        socket.emit('error:sync', { message: 'Не удалось восстановить состояние' });
      }
    });
  }
}