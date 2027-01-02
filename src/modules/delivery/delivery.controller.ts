import { Body, Controller, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { RequireFeature } from '../../common/decorators/require-feature.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { requireTenantId } from '../../common/tenant-required';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { and, eq, isNull } from 'drizzle-orm';
import { couriers } from '../../database/schema/tenant/couriers';
import { withTenantTx } from '../../database/with-tenant-tx';
import { DeliveryService } from './delivery.service';
import { courierAssignSchema, courierEarningsQuerySchema, courierLocationSchema, courierRatingOverrideSchema, deliveryStatusUpdateSchema, feeCalcSchema, orderRatingSchema, type CourierAssignDto, type CourierEarningsQueryDto, type CourierLocationDto, type CourierRatingOverrideDto, type DeliveryStatusUpdateDto, type FeeCalcDto, type OrderRatingDto } from './dto/delivery.dto';
import {
  courierDecisionSchema,
  courierListQuerySchema,
  courierReasonDecisionSchema,
  courierReadySchema,
  courierZoneSchema,
  type CourierDecisionDto,
  type CourierListQueryDto,
  type CourierReadyDto,
  type CourierReasonDecisionDto,
  type CourierZoneDto,
} from './dto/courier-onboarding.dto';

/** Публичный расчёт доставки для витрины ( зона + тариф ). */
@Controller('tenant/delivery')
@RequireFeature('delivery')
export class DeliveryController {
  constructor(private readonly delivery: DeliveryService) {}

  @Public()
  @Post('calculate-fee')
  async calculateFee(@CurrentTenant() tenant: { id: string } | undefined, @Body(zodPipe({ body: feeCalcSchema })) dto: FeeCalcDto) {
    return this.delivery.calculateFee(requireTenantId(tenant), { lat: dto.lat, lon: dto.lon });
  }

  @Get()
  @Roles('TENANT_OWNER', 'MANAGER')
  async list(@CurrentTenant() tenant: { id: string } | undefined) {
    return this.delivery.listDeliveries(requireTenantId(tenant));
  }

  @Post(':id/assign')
  @Roles('TENANT_OWNER', 'MANAGER')
  async assign(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id') id: string,
    @Body(zodPipe({ body: courierAssignSchema })) dto: CourierAssignDto,
  ) {
    return this.delivery.assignCourier(requireTenantId(tenant), id, dto.courierId);
  }

  @Patch(':id/status')
  @Roles('TENANT_OWNER', 'MANAGER', 'COURIER')
  async updateStatus(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string; role: string } | undefined,
    @Param('id') id: string,
    @Body(zodPipe({ body: deliveryStatusUpdateSchema })) dto: DeliveryStatusUpdateDto,
  ) {
    // S8: COURIER меняет статус только своего назначения (ownership — в сервисе).
    return this.delivery.updateDeliveryStatus(
      requireTenantId(tenant),
      id,
      dto.status,
      user ? { role: user.role, userId: user.id } : undefined,
    );
  }
}

/** Справочник курьеров точки (персонал). */
@Controller('tenant/couriers')
@Roles('TENANT_OWNER', 'MANAGER', 'STAFF')
export class CourierDirectoryController {
  constructor(private readonly delivery: DeliveryService) {}

  /** Список курьеров и заявок; ?approval=PENDING|APPROVED|REJECTED|BLOCKED. */
  @Get()
  async list(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Query(zodPipe({ query: courierListQuerySchema })) query: CourierListQueryDto,
  ) {
    return this.delivery.listCouriers(
      requireTenantId(tenant),
      query.approval ? { approval: query.approval } : undefined,
    );
  }

  /** K1: одобрение заявки/разблокированного повторно (PENDING/REJECTED → APPROVED). */
  @Post(':id/approve')
  @Roles('TENANT_OWNER', 'MANAGER')
  async approve(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string } | undefined,
    @Param('id') id: string,
    @Body(zodPipe({ body: courierDecisionSchema })) dto: CourierDecisionDto,
  ) {
    return this.delivery.decideCourier(requireTenantId(tenant), id, 'approve', requireActorId(user), dto.reason);
  }

  /** K1: отклонение заявки (только PENDING, причина обязательна). */
  @Post(':id/reject')
  @Roles('TENANT_OWNER', 'MANAGER')
  async reject(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string } | undefined,
    @Param('id') id: string,
    @Body(zodPipe({ body: courierReasonDecisionSchema })) dto: CourierReasonDecisionDto,
  ) {
    return this.delivery.decideCourier(requireTenantId(tenant), id, 'reject', requireActorId(user), dto.reason);
  }

  /** K1: блокировка курьера — только владелец (причина обязательна). */
  @Post(':id/block')
  @Roles('TENANT_OWNER')
  async block(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string } | undefined,
    @Param('id') id: string,
    @Body(zodPipe({ body: courierReasonDecisionSchema })) dto: CourierReasonDecisionDto,
  ) {
    return this.delivery.decideCourier(requireTenantId(tenant), id, 'block', requireActorId(user), dto.reason);
  }

  /** K1: разблокировка — только владелец; причина опциональна. */
  @Post(':id/unblock')
  @Roles('TENANT_OWNER')
  async unblock(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string } | undefined,
    @Param('id') id: string,
    @Body(zodPipe({ body: courierDecisionSchema })) dto: CourierDecisionDto,
  ) {
    return this.delivery.decideCourier(requireTenantId(tenant), id, 'unblock', requireActorId(user), dto.reason);
  }

  /** Ручная коррекция рейтинга — только владелец точки. */
  @Patch(':id/rating')
  @Roles('TENANT_OWNER')
  async setRating(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id') id: string,
    @Body(zodPipe({ body: courierRatingOverrideSchema })) dto: CourierRatingOverrideDto,
  ) {
    return this.delivery.setCourierRatingOverride(requireTenantId(tenant), id, dto.ratingHundredths);
  }
}

/** Публичные оценки доставленных заказов (витрина): GET/POST без JWT. */
@Controller('tenant/orders')
export class OrderRatingController {
  constructor(private readonly delivery: DeliveryService) {}

  @Public()
  @Get(':orderId/rating')
  async getRating(@CurrentTenant() tenant: { id: string } | undefined, @Param('orderId') orderId: string) {
    return this.delivery.getOrderRating(requireTenantId(tenant), orderId);
  }

  @Public()
  @Post(':orderId/rating')
  async rate(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('orderId') orderId: string,
    @Body(zodPipe({ body: orderRatingSchema })) dto: OrderRatingDto,
  ) {
    return this.delivery.rateOrder(requireTenantId(tenant), orderId, dto.stars, dto.customerPhone);
  }

  /** R1.1c: последняя позиция курьера — по гостевому токену заказа. */
  @Public()
  @Get(':orderId/courier-location')
  async courierLocation(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('orderId') orderId: string,
    @Query('token') token: string | undefined,
  ) {
    return this.delivery.getCourierLocation(
      requireTenantId(tenant),
      orderId,
      typeof token === 'string' && token.length > 0 ? token : null,
    );
  }
}

/** Приложение курьера. */
@Controller('courier')
@Roles('COURIER')
@RequireFeature('delivery')
export class CourierController {
  constructor(private readonly delivery: DeliveryService) {}

  /** K1: мой профиль (статус допуска, зона, готовность, статистика). */
  @Get('profile')
  async profile(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string } | undefined,
  ) {
    return this.delivery.getCourierProfile(requireTenantId(tenant), requireActorId(user));
  }

  /** K1: сохранить рабочую зону (Polygon); запрещено при активной доставке. */
  @Put('zone')
  async updateZone(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string } | undefined,
    @Body(zodPipe({ body: courierZoneSchema })) dto: CourierZoneDto,
  ) {
    return this.delivery.updateCourierZone(requireTenantId(tenant), requireActorId(user), dto.zone);
  }

  /** K1: включить/выключить готовность (включение — APPROVED + зона). */
  @Post('ready')
  async setReady(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string } | undefined,
    @Body(zodPipe({ body: courierReadySchema })) dto: CourierReadyDto,
  ) {
    return this.delivery.setCourierReady(requireTenantId(tenant), requireActorId(user), dto);
  }

  /** Свободные и свои активные задания. */
  @Get('delivery')
  async list(@CurrentTenant() tenant: { id: string } | undefined, @CurrentUser() user: { id: string } | undefined) {
    const courierId = await requireCourierId(requireTenantId(tenant), user?.id);
    return this.delivery.listDeliveries(requireTenantId(tenant), { courierId });
  }

  /** R1.1a: деталь своего назначения (чужая → 404). */
  @Get('delivery/:id')
  async detail(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id') id: string,
    @CurrentUser() user: { id: string } | undefined,
  ) {
    const courierId = await requireCourierId(requireTenantId(tenant), user?.id);
    return this.delivery.getCourierDelivery(requireTenantId(tenant), id, courierId);
  }

  /** R1.1a: заработок за период (?from&to ISO-даты, по умолчанию последние 30 дней). */
  @Get('earnings')
  async earnings(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string } | undefined,
    @Query(zodPipe({ query: courierEarningsQuerySchema })) query: CourierEarningsQueryDto,
  ) {
    const courierId = await requireCourierId(requireTenantId(tenant), user?.id);
    return this.delivery.getCourierEarnings(requireTenantId(tenant), courierId, query.from, query.to);
  }

  /** Взять задание (атомарно: только одному курьеру). */
  @Post('delivery/:id/accept')
  async accept(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id') id: string,
    @CurrentUser() user: { id: string } | undefined,
  ) {
    const courierId = await requireCourierId(requireTenantId(tenant), user?.id);
    return this.delivery.acceptDelivery(requireTenantId(tenant), id, courierId);
  }

  /** R1.1c: публикация живой позиции (только владелец активного назначения). */
  @Post('delivery/:id/location')
  async publishLocation(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id') id: string,
    @CurrentUser() user: { id: string } | undefined,
    @Body(zodPipe({ body: courierLocationSchema })) dto: CourierLocationDto,
  ) {
    const courierId = await requireCourierId(requireTenantId(tenant), user?.id);
    return this.delivery.updateCourierLocation(requireTenantId(tenant), id, courierId, {
      lat: dto.lat,
      lon: dto.lon,
    });
  }
}

/** Идентификатор авторизованного пользователя (для эндпоинтов без courierId). */
function requireActorId(user: { id: string } | undefined): string {
  if (!user?.id) throw new AppError(ErrorCode.UNAUTHORIZED, 'Требуется авторизация');
  return user.id;
}

/** Профиль курьера в тенантовой схеме по public.users.id. */
async function requireCourierId(tenantId: string, userId: string | undefined): Promise<string> {
  if (!userId) throw new AppError(ErrorCode.UNAUTHORIZED, 'Профиль курьера не привязан');
  const rows = await withTenantTx(tenantId, async (tx) =>
    tx
      .select({ id: couriers.id })
      .from(couriers)
      .where(and(eq(couriers.userId, userId), eq(couriers.tenantId, tenantId), isNull(couriers.deletedAt)))
      .limit(1),
  );
  if (!rows[0]) {
    throw new AppError(ErrorCode.NOT_FOUND, 'Профиль курьера не зарегистрирован в точке');
  }
  return rows[0].id;
}