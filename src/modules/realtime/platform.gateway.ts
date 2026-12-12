import { WebSocketGateway } from '@nestjs/websockets';
import { JwtService } from '@nestjs/jwt';
import type { Socket } from 'socket.io';
import { RealtimeGatewayBase, type AuthenticatedContext } from './realtime.gateway';
import { ConnectionRegistry } from './connection-registry';
import type { JwtPayloadShape } from '../../common/decorators/public.decorator';

/**
 * Namespace /platform — платформенные админы (SUPER_ADMIN).
 * Состоят в комнате 'platform' для глобальных рассылок.
 */
@WebSocketGateway({ namespace: '/platform' })
export class PlatformGateway extends RealtimeGatewayBase {
  constructor(registry: ConnectionRegistry, jwt: JwtService) {
    super(registry, jwt);
  }

  protected async authenticate(socket: Socket): Promise<AuthenticatedContext | null> {
    const auth = (socket.handshake.auth ?? {}) as { token?: string };
    if (typeof auth.token !== 'string' || auth.token.length === 0) return null;
    try {
      const payload = this.jwt.verify<JwtPayloadShape>(auth.token);
      if (payload.role !== 'SUPER_ADMIN') return null;
      return { tenantId: null, role: payload.role, userId: payload.sub };
    } catch {
      return null;
    }
  }

  /** Платформенный сокет дополнительно входит в общую комнату. */
  override async handleConnection(socket: Socket): Promise<void> {
    await super.handleConnection(socket);
    if (this.registry.get(socket.id)?.role === 'SUPER_ADMIN') {
      await socket.join('platform');
    }
  }
}