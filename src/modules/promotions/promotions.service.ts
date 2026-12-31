import { Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { promotions, promoCodes } from '../../database/schema/tenant/promotions';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { computePromoDiscount, type PromoType } from './promo-pricing';
import type { PromoCreateDto } from './promotions.dto';

export interface PromoQuote {
  valid: true;
  code: string;
  promotionId: string;
  promoCodeId: string;
  type: string;
  discountKopecks: number;
}

/**
 * Промо-акции и коды тенанта. Правила и скидка — здесь; заказ применяет
 * уже посчитанную скидку. Погашения пишутся в promo_redemptions при заказе.
 */
@Injectable()
export class PromotionsService {
  async create(tenantId: string, dto: PromoCreateDto) {
    const code = dto.code.trim().toUpperCase();
    return withTenantTx(tenantId, async (tx) => {
      const [promotion] = await tx
        .insert(promotions)
        .values({
          tenantId,
          name: dto.name,
          type: dto.type,
          value: dto.value,
          minOrderKopecks: dto.minOrderKopecks,
          maxDiscountKopecks: dto.maxDiscountKopecks ?? null,
          startsAt: dto.startsAt ? new Date(dto.startsAt) : null,
          endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
        })
        .returning();

      const [promoCode] = await tx
        .insert(promoCodes)
        .values({ tenantId, promotionId: promotion!.id, code, usageLimit: dto.usageLimit ?? null })
        .returning();

      return { ...promotion!, code: promoCode!.code, promoCodeId: promoCode!.id };
    });
  }

  async list(tenantId: string) {
    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .select({
          id: promotions.id,
          name: promotions.name,
          type: promotions.type,
          value: promotions.value,
          active: promotions.active,
          endsAt: promotions.endsAt,
          code: promoCodes.code,
          usedCount: promoCodes.usedCount,
          usageLimit: promoCodes.usageLimit,
        })
        .from(promotions)
        .leftJoin(promoCodes, eq(promoCodes.promotionId, promotions.id))
        .where(eq(promotions.tenantId, tenantId));
      return rows;
    });
  }

  /** Валидация кода и расчёт скидки для корзины. */
  async quote(
    tenantId: string,
    rawCode: string,
    subtotalKopecks: number,
    deliveryFeeKopecks: number,
  ): Promise<PromoQuote> {
    const code = rawCode.trim().toUpperCase();
    const subtotal = Math.max(0, Math.trunc(subtotalKopecks));
    const delivery = Math.max(0, Math.trunc(deliveryFeeKopecks));

    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .select({
          id: promoCodes.id,
          code: promoCodes.code,
          usageLimit: promoCodes.usageLimit,
          usedCount: promoCodes.usedCount,
          promotionId: promotions.id,
          type: promotions.type,
          value: promotions.value,
          minOrderKopecks: promotions.minOrderKopecks,
          maxDiscountKopecks: promotions.maxDiscountKopecks,
          startsAt: promotions.startsAt,
          endsAt: promotions.endsAt,
          active: promotions.active,
        })
        .from(promoCodes)
        .innerJoin(promotions, eq(promoCodes.promotionId, promotions.id))
        .where(and(eq(promoCodes.tenantId, tenantId), eq(promoCodes.code, code)))
        .limit(1);

      const row = rows[0];
      if (!row || !row.active) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'Промокод недействителен');
      }
      const now = new Date();
      if (row.startsAt && now < row.startsAt) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'Акция ещё не началась');
      }
      if (row.endsAt && now > row.endsAt) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'Срок действия промокода истёк');
      }
      if (row.minOrderKopecks > subtotal) {
        throw new AppError(
          ErrorCode.VALIDATION_ERROR,
          'Сумма заказа ниже минимальной для промокода',
          { minOrderKopecks: row.minOrderKopecks },
        );
      }
      if (row.usageLimit != null && row.usedCount >= row.usageLimit) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'Лимит использований промокода исчерпан');
      }

      const discountKopecks = computePromoDiscount({
        rule: {
          type: row.type as PromoType,
          value: row.value,
          maxDiscountKopecks: row.maxDiscountKopecks,
        },
        subtotalKopecks: subtotal,
        deliveryFeeKopecks: delivery,
      });

      return {
        valid: true,
        code: row.code,
        promotionId: row.promotionId,
        promoCodeId: row.id,
        type: row.type,
        discountKopecks,
      };
    });
  }
}
