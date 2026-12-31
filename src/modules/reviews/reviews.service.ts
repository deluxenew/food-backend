import { Injectable } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { orderReviews } from '../../database/schema/tenant/reviews';
import { orders } from '../../database/schema/tenant/orders';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { sha256Hex } from '../../common/security/hashing';
import { summarizeReviews } from './review-stats';

export interface CreateReviewInput {
  orderId: string;
  rating: number;
  text?: string | null;
  customerName?: string | null;
  photos?: string[];
  orderAccessToken?: string | null;
}

/** Отзывы клиентов о заказе/точке: создание, публичная лента, сводка, ответ/модерация. */
@Injectable()
export class ReviewsService {
  async create(tenantId: string, input: CreateReviewInput) {
    return withTenantTx(tenantId, async (tx) => {
      const [order] = await tx
        .select({
          id: orders.id,
          customerId: orders.customerId,
          tokenHash: orders.customerAccessTokenHash,
        })
        .from(orders)
        .where(and(eq(orders.id, input.orderId), eq(orders.tenantId, tenantId)))
        .limit(1);

      if (!order) {
        throw new AppError(ErrorCode.NOT_FOUND, 'Заказ не найден');
      }
      // Гостевой заказ защищён токеном — отзыв должен его предъявить.
      if (order.tokenHash) {
        if (
          !input.orderAccessToken ||
          sha256Hex(input.orderAccessToken) !== order.tokenHash
        ) {
          throw new AppError(ErrorCode.FORBIDDEN, 'Нужен токен доступа к заказу');
        }
      }

      const [created] = await tx
        .insert(orderReviews)
        .values({
          tenantId,
          orderId: input.orderId,
          customerId: order.customerId ?? null,
          customerName: input.customerName ?? null,
          rating: input.rating,
          text: input.text?.trim() || null,
          photos: input.photos ?? [],
        })
        .returning();
      return created;
    });
  }

  async listPublic(tenantId: string, limit: number, offset: number) {
    return withTenantTx(tenantId, async (tx) =>
      tx
        .select()
        .from(orderReviews)
        .where(and(eq(orderReviews.tenantId, tenantId), eq(orderReviews.status, 'PUBLISHED')))
        .orderBy(desc(orderReviews.createdAt))
        .limit(Math.min(50, Math.max(1, limit)))
        .offset(Math.max(0, offset)),
    );
  }

  async summary(tenantId: string) {
    const ratings = await withTenantTx(tenantId, async (tx) =>
      tx
        .select({ rating: orderReviews.rating })
        .from(orderReviews)
        .where(and(eq(orderReviews.tenantId, tenantId), eq(orderReviews.status, 'PUBLISHED'))),
    );
    return summarizeReviews(ratings.map((r) => r.rating));
  }

  async reply(tenantId: string, reviewId: string, reply: string) {
    return withTenantTx(tenantId, async (tx) => {
      const [updated] = await tx
        .update(orderReviews)
        .set({ reply: reply.trim(), updatedAt: new Date() })
        .where(and(eq(orderReviews.id, reviewId), eq(orderReviews.tenantId, tenantId)))
        .returning();
      if (!updated) throw new AppError(ErrorCode.NOT_FOUND, 'Отзыв не найден');
      return updated;
    });
  }

  async setStatus(tenantId: string, reviewId: string, status: 'PENDING' | 'PUBLISHED' | 'HIDDEN') {
    return withTenantTx(tenantId, async (tx) => {
      const [updated] = await tx
        .update(orderReviews)
        .set({ status, updatedAt: new Date() })
        .where(and(eq(orderReviews.id, reviewId), eq(orderReviews.tenantId, tenantId)))
        .returning();
      if (!updated) throw new AppError(ErrorCode.NOT_FOUND, 'Отзыв не найден');
      return updated;
    });
  }
}
