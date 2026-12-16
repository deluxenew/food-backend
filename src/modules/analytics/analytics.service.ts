import { Injectable } from '@nestjs/common';
import { and, count, desc, eq, gte, lt, sql, sum } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { orders } from '../../database/schema/tenant/orders';
import { orderItems } from '../../database/schema/tenant/order-items';
import { orderStatsDaily } from '../../database/schema/tenant/order-stats-daily';
import { adStatsDaily } from '../../database/schema/tenant/ad-stats-daily';
import { fetchAdCampaignDayStats, listAllTenants } from './public-stats';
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

    // Рекламные данные public-платформы — читаем из платформенной БД вне tx тенанта.
    const adRows = await fetchAdCampaignDayStats(tenantId, dayStart, dayEnd);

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

      // Топ-3 продукта дня по Quantity + выручка по price-снапшоту строк
      // (без выручки фронт показывал в «Топ товаров» нули).
      const topRows = await tx
        .select({
          name: orderItems.productNameSnapshot,
          qty: sql<number>`SUM(${orderItems.quantity})::int`,
          revenueKopecks: sql<number>`SUM(${orderItems.quantity} * ${orderItems.unitPriceKopecksSnapshot})::bigint`,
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
          topProducts: topRows.map((r) => ({ name: r.name, quantity: r.qty, revenueKopecks: Number(r.revenueKopecks ?? 0) })),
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
            topProducts: topRows.map((r) => ({ name: r.name, quantity: r.qty, revenueKopecks: Number(r.revenueKopecks ?? 0) })),
            updatedAt: new Date(),
          },
        });

      // ad_stats_daily — тенантовая таблица: запись через withTenantTx
      // (search_path = схема тенанта). Раньше строки писались через публичный db
      // без search_path — нарушение арх-правила 5 (и рантайм-ошибка: таблицы в
      // public-схеме нет).
      for (const row of adRows) {
        await tx
          .insert(adStatsDaily)
          .values({ tenantId, date: dayStr, campaignId: row.campaignId, impressions: row.impressions, clicks: row.clicks, ctr: row.ctr, updatedAt: new Date() })
          .onConflictDoUpdate({
            target: [adStatsDaily.tenantId, adStatsDaily.date, adStatsDaily.campaignId],
            set: { impressions: row.impressions, clicks: row.clicks, ctr: row.ctr, updatedAt: new Date() },
          });
      }
    });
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
    const tenantRows = await listAllTenants();
    const out: { tenantId: string; slug: string; stats: DailyStats[] }[] = [];
    for (const t of tenantRows) {
      out.push({ tenantId: t.id, slug: t.slug, stats: await this.history(t.id, 7) });
    }
    return out;
  }
}