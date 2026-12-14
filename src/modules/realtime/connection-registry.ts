import { Injectable } from '@nestjs/common';
import type { HeartbeatState } from './heartbeat';

export interface ConnectionInfo {
  socketId: string;
  namespace: string;
  tenantId: string | null;
  role: string | null;
  userId: string | null;
  connectedAt: Date;
  /**
   * Состояние heartbeat (P3): lastPingAt/lastAckAt/missedAcks/lastPingSeq.
   * null — heartbeat ещё не стартовал (соединение в стадии auth).
   */
  heartbeat: HeartbeatState | null;
}

/**
 * Реестр живых соединений (не socket.connected — сам сокет может отваливаться).
 * Хранит привязку socket → тенант/роль для аудита и метрик, а также
 * heartbeat-наблюдаемость соединения (P3).
 */
@Injectable()
export class ConnectionRegistry {
  private readonly connections = new Map<string, ConnectionInfo>();

  register(info: ConnectionInfo): void {
    this.connections.set(info.socketId, info);
  }

  unregister(socketId: string): void {
    this.connections.delete(socketId);
  }

  get(socketId: string): ConnectionInfo | undefined {
    return this.connections.get(socketId);
  }

  /** Обновить heartbeat-состояние соединения (вызывается монитором). */
  updateHeartbeat(socketId: string, state: HeartbeatState): void {
    const info = this.connections.get(socketId);
    if (info) info.heartbeat = state;
  }

  /** Все соединения тенанта (для метрик/отладки). */
  byTenant(tenantId: string): ConnectionInfo[] {
    return [...this.connections.values()].filter((c) => c.tenantId === tenantId);
  }

  count(): number {
    return this.connections.size;
  }
}