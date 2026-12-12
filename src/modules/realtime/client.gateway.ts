import { WebSocketGateway } from '@nestjs/websockets';
import type { Socket } from 'socket.io';
import { eq } from 'drizzle-orm';
import { db } from '../../database/connection';
import { tenants } from '../../database/schema/public/tenants';
import { RealtimeGatewayBase, type AuthenticatedContext } from './realtime.gateway';
import { ConnectionRegistry } from './connection-registry';
import { JwtService } from '@nestjs/jwt';
import type { JwtPayloadShape } from '../../common/decorators/public.decorator';

/**
 * Namespace /client — витрина (гости и авторизованные клиенты).
 * Аутентификация опциональна: guest-вход по tenantSlug из handshake.auth,
 * либо access-JWT (тогда сокет привязывается к user-комнате).
 */
@WebSocketGateway({ namespace: '/client' })
export class ClientGateway extends RealtimeGatewayBase {
  constructor(registry: ConnectionRegistry, jwt: JwtService) {
    super(registry, jwt);
  }

  protected async authenticate(socket: Socket): Promise<AuthenticatedContext | null> {
    const auth = (socket.handshake.auth ?? {}) as { token?: string; tenantSlug?: string };

    // Вариант 1: access-JWT клиента/персонала.
    if (typeof auth.token === 'string' && auth.token.length > 0) {
      try {
        const payload = this.jwt.verify<JwtPayloadShape>(auth.token);
        return { tenantId: payload.tenantId, role: payload.role, userId: payload.sub };
      } catch {
        this.logger.debug('Невалидный JWT в handshake /client');
        return null;
      }
    }

    // Вариант 2: гость — tenantSlug из handshake.auth.
    if (typeof auth.tenantSlug === 'string' && auth.tenantSlug.length > 0) {
      const [tenant] = await db
        .select({ id: tenants.id, status: tenants.status })
        .from(tenants)
        .where(eq(tenants.slug, auth.tenantSlug))
        .limit(1);
      if (!tenant || tenant.status !== 'ACTIVE') return null;
      return { tenantId: tenant.id, role: null, userId: null };
    }

    return null;
  }
}