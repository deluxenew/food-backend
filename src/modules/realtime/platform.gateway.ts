import { WebSocketGateway } from '@nestjs/websockets';
import { JwtService } from '@nestjs/jwt';
import type { Socket } from 'socket.io';
import { isNull } from 'drizzle-orm';
import { RealtimeGatewayBase, type AuthenticatedContext } from './realtime.gateway';
import { JWT_VERIFY_OPTIONS } from '../../common/auth/jwt-options';
import { ConnectionRegistry } from './connection-registry';
import type { JwtPayloadShape } from '../../common/decorators/public.decorator';
import { outboxEvents } from '../../database/schema/public/outbox-events';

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
      const payload = this.jwt.verify<JwtPayloadShape>(auth.token, JWT_VERIFY_OPTIONS);
      if (payload.role !== 'SUPER_ADMIN') return null;
      return { tenantId: null, role: payload.role, userId: payload.sub, email: payload.email ?? null, emailVerified: payload.emailVerified === true, orderId: null }; // A3
    } catch {
      return null;
    }
  }

  /** Платформенный сокет дополнительно входит в общую комнату. */
  protected override async joinRooms(socket: Socket, auth: AuthenticatedContext): Promise<void> {
    await super.joinRooms(socket, auth); // user-комната
    if (auth.role === 'SUPER_ADMIN') {
      await socket.join('platform');
    }
  }

  /** sync:resume у /platform: только глобальные события (tenantId IS NULL). */
  protected override buildResumeCondition(_socket: Socket, _auth: AuthenticatedContext) {
    return isNull(outboxEvents.tenantId);
  }
}