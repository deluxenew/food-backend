import { WebSocketGateway } from '@nestjs/websockets';
import { JwtService } from '@nestjs/jwt';
import type { Socket } from 'socket.io';
import { and, desc, eq, inArray, isNull, type SQL } from 'drizzle-orm';
import { RealtimeGatewayBase, type AuthenticatedContext } from './realtime.gateway';
import { JWT_VERIFY_OPTIONS } from '../../common/auth/jwt-options';
import { ConnectionRegistry } from './connection-registry';
import { ClientGateway } from './client.gateway';
import { courierResumeScope } from './courier-resume-scope';
import { withTenantTx } from '../../database/with-tenant-tx';
import { couriers } from '../../database/schema/tenant/couriers';
import { deliveryOrders } from '../../database/schema/tenant/delivery-orders';
import { assertCanTrack, COURIER_LOCATION_THROTTLE_MS, isValidCoordinate, LIVE_DELIVERY_STATUSES } from '../../common/geo/courier-location';
import { detectSpeedAnomaly } from '../../common/geo/speed-anomaly';
import { saveCourierLocation } from '../../common/redis/courier-location-cache';
import {
  clearGeoAlertMarker,
  readCourierPresence,
  saveCourierGeoLast,
  saveCourierPresence,
} from '../../common/redis/courier-presence-cache';
import { configuration } from '../../config/configuration';
import { writeOutboxEvent } from '../outbox/outbox.service';
import type { JwtPayloadShape } from '../../common/decorators/public.decorator';

const STAFF_ROLES = new Set(['TENANT_OWNER', 'MANAGER', 'STAFF', 'COURIER']);

/**
 * Namespace /staff — планшет кухни, менеджер, курьер.
 * Требуется access-JWT с ролью персонала и tenantId.
 */
@WebSocketGateway({ namespace: '/staff' })
export class StaffGateway extends RealtimeGatewayBase {
  constructor(
    registry: ConnectionRegistry,
    jwt: JwtService,
    private readonly clientGateway: ClientGateway,
  ) {
    super(registry, jwt);
  }

  /**
   * R1.1c: курьер шлёт courier:location {deliveryId, lat, lon} — не чаще раза
   * в 5 с, только владелец назначения. Последняя точка — в Redis (TTL 120 с),
   * клиенту уходит проекция delivery:location в комнату заказа.
   */
  protected override registerExtraHandlers(socket: Socket): void {
    let lastLocationSentAt = 0;
    let lastPresenceSentAt = 0;
    socket.on('courier:location', async (input: { deliveryId?: string; lat?: number; lon?: number }) => {
      try {
        const auth = await this.awaitReady(socket);
        if (!auth || auth.role !== 'COURIER' || !auth.tenantId || !auth.userId) return;
        const tenantId = auth.tenantId;
        const userId = auth.userId;
        const now = Date.now();
        if (now - lastLocationSentAt < COURIER_LOCATION_THROTTLE_MS) return;
        const deliveryId = typeof input?.deliveryId === 'string' ? input.deliveryId : '';
        const lat = input?.lat;
        const lon = input?.lon;
        if (!deliveryId || typeof lat !== 'number' || typeof lon !== 'number' || !isValidCoordinate(lat, lon)) return;
        lastLocationSentAt = now;

        const published = await withTenantTx(tenantId, async (tx) => {
          const [row] = await tx
            .select({ id: deliveryOrders.id, orderId: deliveryOrders.orderId, status: deliveryOrders.status, courierId: deliveryOrders.courierId })
            .from(deliveryOrders)
            .where(and(eq(deliveryOrders.id, deliveryId), eq(deliveryOrders.tenantId, tenantId)))
            .limit(1);
          if (!row) return null;
          const [courier] = await tx
            .select({ id: couriers.id })
            .from(couriers)
            .where(and(eq(couriers.userId, userId), eq(couriers.tenantId, tenantId)))
            .limit(1);
          if (!courier) return null;
          assertCanTrack({ status: row.status, courierId: row.courierId, callerCourierId: courier.id });
          const point = { orderId: row.orderId, lat, lon, recordedAt: new Date().toISOString() };
          await saveCourierLocation(tenantId, row.id, point);
          return { deliveryId: row.id, ...point };
        });
        if (published) {
          this.clientGateway.emitToOrder(published.orderId, 'delivery:location', published);
        }
      } catch {
        // Ошибки валидации/доступа не роняют сокет курьера.
      }
    });

    /**
     * K2 (docs/realtime.md §Presence, docs/courier-system.md §5): курьер шлёт
     * courier:presence {lat, lon} (без deliveryId), роль COURIER, троттл 5 с.
     * Точка — в Redis courier:loc:{tenantId}:{courierId} (TTL 120 с) + маркер
     * «последняя известная» (возраст для watchdog переживает TTL presence).
     *
     * Дополнительно:
     *  - антифрод: сравнение с ПРЕДЫДУЩЕЙ точкой до перезаписи → скорость выше
     *    SPEED_ANOMALY_KMH → outbox courier.speed_anomaly (журнал; админ-фильтр
     *    «флаги» и дашборд — K6);
     *  - «одна точка входа»: при активной доставке обновляется и per-delivery
     *    кэш, и клиентская проекция delivery:location (существующий R1.1c путь);
     *  - свежий presence снимает NX-маркер алерта «связь потеряна» (конец эпизода).
     */
    socket.on('courier:presence', async (input: { lat?: number; lon?: number }) => {
      try {
        const auth = await this.awaitReady(socket);
        if (!auth || auth.role !== 'COURIER' || !auth.tenantId || !auth.userId) return;
        const tenantId = auth.tenantId;
        const userId = auth.userId;
        const now = Date.now();
        if (now - lastPresenceSentAt < COURIER_LOCATION_THROTTLE_MS) return;
        const lat = input?.lat;
        const lon = input?.lon;
        if (typeof lat !== 'number' || typeof lon !== 'number' || !isValidCoordinate(lat, lon)) return;
        lastPresenceSentAt = now;

        // Курьер и его активная доставка (владелец точки гарантирован ролью + tenantId).
        const ctx = await withTenantTx(tenantId, async (tx) => {
          const [courier] = await tx
            .select({ id: couriers.id })
            .from(couriers)
            .where(and(eq(couriers.userId, userId), eq(couriers.tenantId, tenantId), isNull(couriers.deletedAt)))
            .limit(1);
          if (!courier) return null;
          const [active] = await tx
            .select({ id: deliveryOrders.id, orderId: deliveryOrders.orderId })
            .from(deliveryOrders)
            .where(
              and(
                eq(deliveryOrders.tenantId, tenantId),
                eq(deliveryOrders.courierId, courier.id),
                inArray(deliveryOrders.status, [...LIVE_DELIVERY_STATUSES]),
              ),
            )
            .orderBy(desc(deliveryOrders.createdAt))
            .limit(1);
          return { courierId: courier.id, active };
        });
        if (!ctx) return;

        const recordedAt = new Date().toISOString();

        // Антифрод: старая точка читается ДО перезаписи presence.
        const prev = await readCourierPresence(tenantId, ctx.courierId);
        if (prev) {
          const thresholdKmh = configuration().SPEED_ANOMALY_KMH;
          const anomaly = detectSpeedAnomaly({ prev, next: { lat, lon, recordedAt }, thresholdKmh });
          if (anomaly.isAnomaly) {
            await withTenantTx(tenantId, async (tx) => {
              await writeOutboxEvent(tx, {
                eventType: 'courier.speed_anomaly',
                aggregateType: 'courier',
                aggregateId: ctx.courierId,
                payload: {
                  courierId: ctx.courierId,
                  speedKmh: anomaly.speedKmh,
                  distanceMeters: anomaly.distanceMeters,
                  thresholdKmh,
                  prevRecordedAt: prev.recordedAt,
                  recordedAt,
                },
                tenantId,
              });
            });
            this.logger.warn(`K2 антифрод: курьер ${ctx.courierId} — скорость ${anomaly.speedKmh} км/ч > ${thresholdKmh}`);
          }
        }

        await saveCourierPresence(tenantId, ctx.courierId, { lat, lon, recordedAt });
        await saveCourierGeoLast(tenantId, ctx.courierId, recordedAt);
        // Конец эпизода молчания: алерт сможет сработать снова при новом молчании.
        await clearGeoAlertMarker(tenantId, ctx.courierId);

        // «Одна точка входа»: активная доставка → per-delivery кэш + клиенту.
        if (ctx.active) {
          const point = { orderId: ctx.active.orderId, lat, lon, recordedAt };
          await saveCourierLocation(tenantId, ctx.active.id, point);
          this.clientGateway.emitToOrder(ctx.active.orderId, 'delivery:location', { deliveryId: ctx.active.id, ...point });
        }
      } catch {
        // Ошибки валидации/доступа не роняют сокет курьера.
      }
    });
  }

  /**
   * S8: scope sync:resume для COURIER — только свои назначения и связанные
   * заказы (чужие события точки курьеру не реплеятся). Нет профиля/доставок
   * → пустой scope (events: [] без похода в outbox). OWNER/MANAGER/STAFF —
   * базовое поведение (события тенанта).
   */
  protected override async buildResumeCondition(socket: Socket, auth: AuthenticatedContext): Promise<SQL | null | undefined> {
    if (auth.role !== 'COURIER' || !auth.tenantId || !auth.userId) {
      return super.buildResumeCondition(socket, auth);
    }
    const tenantId = auth.tenantId;
    const userId = auth.userId;
    const rows = await withTenantTx(tenantId, async (tx) => {
      const [courier] = await tx
        .select({ id: couriers.id })
        .from(couriers)
        .where(and(eq(couriers.userId, userId), eq(couriers.tenantId, tenantId), isNull(couriers.deletedAt)))
        .limit(1);
      if (!courier) return [];
      return tx
        .select({ id: deliveryOrders.id, orderId: deliveryOrders.orderId })
        .from(deliveryOrders)
        .where(eq(deliveryOrders.courierId, courier.id));
    });
    const deliveryIds = rows.map((r) => r.id);
    const orderIds = rows.map((r) => r.orderId).filter((id): id is string => Boolean(id));
    return courierResumeScope(deliveryIds, orderIds);
  }

  protected async authenticate(socket: Socket): Promise<AuthenticatedContext | null> {
    const auth = (socket.handshake.auth ?? {}) as { token?: string };
    if (typeof auth.token !== 'string' || auth.token.length === 0) return null;
    try {
      const payload = this.jwt.verify<JwtPayloadShape>(auth.token, JWT_VERIFY_OPTIONS);
      if (!payload.tenantId || !STAFF_ROLES.has(payload.role)) {
        this.logger.debug(`Отказ /staff: role=${payload.role}`);
        return null;
      }
      // T11: персонал приостановленного/закрытого тенанта не подключается —
      // проверка ACTIVE-статуса точки, зеркало /client (loadActiveTenantById).
      const tenant = await this.loadActiveTenant(payload.tenantId);
      if (!tenant) {
        this.logger.debug(`Отказ /staff: тенант не ACTIVE (id=${payload.tenantId})`);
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