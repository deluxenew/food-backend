import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { requireTenantId } from '../../common/tenant-required';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { ReviewsService } from './reviews.service';

const createReviewSchema = z.object({
  orderId: z.string().uuid(),
  rating: z.coerce.number().int().min(1).max(5),
  text: z.string().trim().max(1000).optional(),
  customerName: z.string().trim().max(120).optional(),
  photos: z.array(z.string().url()).max(6).optional(),
  orderAccessToken: z.string().trim().max(128).optional(),
});

const replySchema = z.object({ reply: z.string().trim().min(1).max(1000) });
const statusSchema = z.object({
  status: z.enum(['PENDING', 'PUBLISHED', 'HIDDEN']),
});

/**
 * Отзывы о заказе/точке. Префикс `/tenant/reviews` резолвится middleware.
 * Чтение и создание — публичные (гость с токеном заказа), модерация — owner/manager.
 */
@Controller('tenant/reviews')
export class ReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  @Public()
  @Get()
  list(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.reviews.listPublic(
      requireTenantId(tenant),
      limit ? Number(limit) : 20,
      offset ? Number(offset) : 0,
    );
  }

  @Public()
  @Get('summary')
  summary(@CurrentTenant() tenant: { id: string } | undefined) {
    return this.reviews.summary(requireTenantId(tenant));
  }

  @Public()
  @Post()
  create(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Body(zodPipe({ body: createReviewSchema })) body: z.infer<typeof createReviewSchema>,
  ) {
    return this.reviews.create(requireTenantId(tenant), body);
  }

  @Patch(':id/reply')
  @Roles('TENANT_OWNER', 'MANAGER')
  reply(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id') id: string,
    @Body(zodPipe({ body: replySchema })) body: z.infer<typeof replySchema>,
  ) {
    return this.reviews.reply(requireTenantId(tenant), id, body.reply);
  }

  @Patch(':id/status')
  @Roles('TENANT_OWNER', 'MANAGER')
  setStatus(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id') id: string,
    @Body(zodPipe({ body: statusSchema })) body: z.infer<typeof statusSchema>,
  ) {
    return this.reviews.setStatus(requireTenantId(tenant), id, body.status);
  }
}
