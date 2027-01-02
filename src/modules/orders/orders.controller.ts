import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBody } from '@nestjs/swagger';
import { zodJsonSchema } from '../../common/swagger/openapi';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Idempotent } from '../../common/decorators/idempotent.decorator';
import { OptionalAuth, Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { requireTenantId } from '../../common/tenant-required';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { OrdersService } from './orders.service';
import {
  cancelOrderSchema,
  createOrderSchema,
  customerCancelSchema,
  orderListQuerySchema,
  statusUpdateSchema,
  uuidParamSchema,
  type CancelOrderDto,
  type CreateOrderDto,
  type CustomerCancelDto,
  type OrderListQuery,
  type StatusUpdateDto,
} from './dto/orders.dto';

const STAFF_ROLES = ['TENANT_OWNER', 'MANAGER', 'STAFF'] as const;

@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  /**
   * Создание заказа (гость или авторизованный клиент).
   * Idempotency-Key обязателен для повторных отправок.
   */
  @Public()
  @Idempotent()
  @Post()
  @ApiBody({ schema: zodJsonSchema(createOrderSchema) })
  async create(@CurrentTenant() tenant: { id: string } | undefined, @Body(zodPipe({ body: createOrderSchema })) dto: CreateOrderDto) {
    return this.orders.createOrder(requireTenantId(tenant), dto);
  }

  /** Список заказов точки (персонал). */
  @Roles(...STAFF_ROLES)
  @Get()
  async list(@CurrentTenant() tenant: { id: string } | undefined, @Query(zodPipe({ query: orderListQuerySchema })) query: OrderListQuery) {
    const { items, total } = await this.orders.listOrders(requireTenantId(tenant), query);
    return { data: items, meta: { page: query.page, pageSize: query.pageSize, total } };
  }

  /**
   * Заказ: персонал — любой (JWT); гость — только со своим customerAccessToken (?token=).
   * JWT опционален: без него доступ решает токен заказа (403 при отсутствии).
   */
  @OptionalAuth()
  @Get(':id')
  async get(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id', zodPipe({ param: uuidParamSchema })) id: string,
    @CurrentUser() user: { role: string } | undefined,
    @Query('token') token: string | undefined,
  ) {
    return this.orders.getOrder(requireTenantId(tenant), id, {
      userRole: user?.role ?? null,
      token: typeof token === 'string' ? token : null,
    });
  }

  /** Смена статуса (оптимистичная блокировка по version). */
  @Roles(...STAFF_ROLES)
  @Patch(':id/status')
  async updateStatus(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id', zodPipe({ param: uuidParamSchema })) id: string,
    @Body(zodPipe({ body: statusUpdateSchema })) dto: StatusUpdateDto,
  ) {
    return this.orders.updateStatus(requireTenantId(tenant), id, dto.status, dto.version);
  }

  /** Отмена заказа. */
  @Roles(...STAFF_ROLES)
  @Post(':id/cancel')
  async cancel(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id', zodPipe({ param: uuidParamSchema })) id: string,
    @Body(zodPipe({ body: cancelOrderSchema })) dto: CancelOrderDto,
  ) {
    return this.orders.cancelOrder(requireTenantId(tenant), id, dto);
  }

  /**
   * R1.5a: отмена клиентом — CUSTOMER-JWT (своя карточка) или guest token
   * из ?token=. Только CREATED/CONFIRMED в окне tenant_settings.cancelWindowMin.
   */
  @OptionalAuth()
  @Post(':id/cancel-by-customer')
  async cancelByCustomer(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id', zodPipe({ param: uuidParamSchema })) id: string,
    @CurrentUser() user: { id: string; role: string } | undefined,
    @Query('token') token: string | undefined,
    @Body(zodPipe({ body: customerCancelSchema })) dto: CustomerCancelDto,
  ) {
    return this.orders.cancelByCustomer(requireTenantId(tenant), id, dto, {
      userId: user?.id ?? null,
      role: user?.role ?? null,
      token: typeof token === 'string' ? token : null,
    });
  }
}