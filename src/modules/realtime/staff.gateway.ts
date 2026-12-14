import { WebSocketGateway } from '@nestjs/websockets';
import { JwtService } from '@nestjs/jwt';
import type { Socket } from 'socket.io';
import { RealtimeGatewayBase, type AuthenticatedContext } from './realtime.gateway';
import { ConnectionRegistry } from './connection-registry';
import type { JwtPayloadShape } from '../../common/decorators/public.decorator';

const STAFF_ROLES = new Set(['TENANT_OWNER', 'MANAGER', 'STAFF', 'COURIER']);

/**
 * Namespace /staff — планшет кухни, менеджер, курьер.
 * Требуется access-JWT с ролью персонала и tenantId.
 */
@WebSocketGateway({ namespace: '/staff' })
export class StaffGateway extends RealtimeGatewayBase {
  constructor(registry: ConnectionRegistry, jwt: JwtService) {
    super(registry, jwt);
  }

  protected async authenticate(socket: Socket): Promise<AuthenticatedContext | null> {
    const auth = (socket.handshake.auth ?? {}) as { token?: string };
    if (typeof auth.token !== 'string' || auth.token.length === 0) return null;
    try {
      const payload = this.jwt.verify<JwtPayloadShape>(auth.token);
      if (!payload.tenantId || !STAFF_ROLES.has(payload.role)) {
        this.logger.debug(`Отказ /staff: role=${payload.role}`);
        return null;
      }
      return {
        tenantId: payload.tenantId,
        role: payload.role,
        userId: payload.sub,
        email: payload.email ?? null,
        emailVerified: payload.emailVerified === true, // A3
        orderId: null,
      };
    } catch {
      this.logger.debug('Невалидный JWT в handshake /staff');
      return null;
    }
  }
}