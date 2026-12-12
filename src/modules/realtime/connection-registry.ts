import { Injectable } from '@nestjs/common';

export interface ConnectionInfo {
  socketId: string;
  namespace: string;
  tenantId: string | null;
  role: string | null;
  userId: string | null;
  connectedAt: Date;
}

/**
 * Реестр живых соединений (не socket.connected — сам сокет может отваливаться).
 * Хранит привязку socket → тенант/роль для аудита и метрик.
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

  /** Все соединения тенанта (для метрик/отладки). */
  byTenant(tenantId: string): ConnectionInfo[] {
    return [...this.connections.values()].filter((c) => c.tenantId === tenantId);
  }

  count(): number {
    return this.connections.size;
  }
}