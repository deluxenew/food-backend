import { Injectable } from '@nestjs/common';
import { and, count, desc, eq, gte, lt, sql, sum } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { orders } from '../../database/schema/tenant/orders';
import { orderItems } from '../../database/schema/tenant/order-items';
import { orderStatsDaily } from '../../database/schema/tenant/order-stats-daily';
import { adStatsDaily } from '../../database/schema/tenant/ad-stats-daily';
import { db } from '../../database/connection';
import { tenants } from '../../database/schema/public/tenants';
import { adImpressions } from '../../database/schema/public/ad-impressions';
import { adClicks } from '../../database/schema/public/ad-clicks';
import { kopecksToRubbles } from '../../common/money/money';

export interface DailyStats {
  date: string;
  orderCount: number;
  revenue: string;
  avgCheck: string;
  cancelledCount: number;
  avgCookingMinutes: number;
  topProducts: unknown;
}

@Injectable()
export class AnalyticsService {
  /**
   * Идемпотентная ночная агрегация по дню (upsert по PK tenant+date).
   * Вызывается nightly-джобой; повторный запуск перезаписывает строку.
   */
  async aggregateDay(tenantId: string, day: Date): Promise<void> {
    const dayStr = day.toISOString().slice(0, 10);
    const dayStart = new Date(`${dayStr}T00:00:00.000Z`);
    const dayEnd = new Date(`${dayStr}T23:59:59.999Z`);

    await withTenantTx(tenantId, async (tx) => {
      const [agg] = await tx
        .select({
          orderCount: count(),
          revenueKopecks: sum(orders.totalKopecks),
          cancelledCount: sql<number>`COUNT(*) FILTER (WHERE ${orders.status} = 'CANCELLED')`,
          avgCookingMinutes: sql<number>`COALESCE(ROUND(AVG(EXTRACT(EPOCH FROM (${orders.readyAt} - ${orders.confirmedAt})) / 60))::int, 0)`,
        })
        .from(orders)
        .where(and(eq(orders.tenantId, tenantId), gte(orders.createdAt, dayStart), lt(orders.createdAt, dayEnd)));

      const total = agg?.orderCount ?? 0;
      const revenue = Number(agg?.revenueKopecks ?? 0);
      const avgCheck = total > 0 ? Math.round(revenue / total) : 0;

      // Топ-3 продукта дня по Quantity.
      const topRows = await tx
        .select({
          name: orderItems.productNameSnapshot,
          qty: sql<number>`SUM(${orderItems.quantity})::int`,
        })
        .from(orderItems)
        .innerJoin(orders, eq(orders.id, orderItems.orderId))
        .where(and(eq(orders.tenantId, tenantId), gte(orders.createdAt, dayStart), lt(orders.createdAt, dayEnd)))
        .groupBy(orderItems.productNameSnapshot)
        .orderBy(desc(sql`SUM(${orderItems.quantity})`))
        .limit(3);

      await tx
        .insert(orderStatsDaily)
        .values({
          tenantId,
          date: dayStr,
          orderCount: total,
          revenueKopecks: revenue,
          avgCheckKopecks: avgCheck,
          cancelledCount: agg?.cancelledCount ?? 0,
          avgCookingMinutes: agg?.avgCookingMinutes ?? 0,
          topProducts: topRows.map((r) => ({ name: r.name, quantity: r.qty })),
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [orderStatsDaily.tenantId, orderStatsDaily.date],
          set: {
            orderCount: total,
            revenueKopecks: revenue,
            avgCheckKopecks: avgCheck,
            cancelledCount: agg?.cancelledCount ?? 0,
            avgCookingMinutes: agg?.avgCookingMinutes ?? 0,
            topProducts: topRows.map((r) => ({ name: r.name, quantity: r.qty })),
            updatedAt: new Date(),
          },
        });
    });

    await this.aggregateAdDay(tenantId, dayStr, dayStart, dayEnd);
  }

  /** Агрегация рекламных показов/кликов за день (public-таблицы → tenant-строка). */
  private async aggregateAdDay(tenantId: string, dayStr: string, dayStart: Date, dayEnd: Date): Promise<void> {
    const campaignRows = await db
      .select({
        campaignId: adImpressions.campaignId,
        impressions: count(),
      })
      .from(adImpressions)
      .where(and(eq(adImpressions.tenantId, tenantId), gte(adImpressions.createdAt, dayStart), lt(adImpressions.createdAt, dayEnd)))
      .groupBy(adImpressions.campaignId);

    for (const row of campaignRows) {
      const [clickRow] = await db
        .select({ clicks: count() })
        .from(adClicks)
        .where(
          and(
            eq(adClicks.tenantId, tenantId),
            eq(adClicks.campaignId, row.campaignId),
            gte(adClicks.createdAt, dayStart),
            lt(adClicks.createdAt, dayEnd),
          ),
        );
      const clicks = clickRow?.clicks ?? 0;
      const ctr = row.impressions > 0 ? Number(((clicks / row.impressions) * 100).toFixed(2)) : 0;

      await db
        .insert(adStatsDaily)
        .values({ tenantId, date: dayStr, campaignId: row.campaignId, impressions: row.impressions, clicks, ctr, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: [adStatsDaily.tenantId, adStatsDaily.date, adStatsDaily.campaignId],
          set: { impressions: row.impressions, clicks, ctr, updatedAt: new Date() },
        });
    }
  }

  /** История агрегатов точки (персонал). */
  async history(tenantId: string, days = 30): Promise<DailyStats[]> {
    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .select()
        .from(orderStatsDaily)
        .where(eq(orderStatsDaily.tenantId, tenantId))
        .orderBy(desc(orderStatsDaily.date))
        .limit(days);
      return rows.map((r) => ({
        date: r.date,
        orderCount: r.orderCount,
        revenue: kopecksToRubbles(r.revenueKopecks),
        avgCheck: kopecksToRubbles(r.avgCheckKopecks),
        cancelledCount: r.cancelledCount,
        avgCookingMinutes: r.avgCookingMinutes,
        topProducts: r.topProducts,
      }));
    });
  }

  /** Платформа: история по всем тенантам (SUPER_ADMIN). */
  async platformSummary() {
    const tenantRows = await db.select({ id: tenants.id, slug: tenants.slug }).from(tenants);
    const out: { tenantId: string; slug: string; stats: DailyStats[] }[] = [];
    for (const t of tenantRows) {
      out.push({ tenantId: t.id, slug: t.slug, stats: await this.history(t.id, 7) });
    }
    return out;
  }
}