/**
 * Платформенные (public) данные для аналитики: рекламные показы/клики и список
 * тенантов. Файл НЕ импортирует тенант-схемы — арх-правило 5 (boundaries.spec.ts):
 * тенантовая таблица ad_stats_daily пишется из analytics.service через withTenantTx.
 */
import { and, count, eq, gte, lt } from 'drizzle-orm';
import { db } from '../../database/connection';
import { tenants } from '../../database/schema/public/tenants';
import { adImpressions } from '../../database/schema/public/ad-impressions';
import { adClicks } from '../../database/schema/public/ad-clicks';

export interface AdCampaignDayStats {
  campaignId: string;
  impressions: number;
  clicks: number;
  /** CTR в процентах (в ad_stats_daily — numeric(5,2)). */
  ctr: number;
}

/** Показы/клики рекламы по кампаниям за день (public-таблицы платформы). */
export async function fetchAdCampaignDayStats(tenantId: string, dayStart: Date, dayEnd: Date): Promise<AdCampaignDayStats[]> {
  const campaignRows = await db
    .select({ campaignId: adImpressions.campaignId, impressions: count() })
    .from(adImpressions)
    .where(and(eq(adImpressions.tenantId, tenantId), gte(adImpressions.createdAt, dayStart), lt(adImpressions.createdAt, dayEnd)))
    .groupBy(adImpressions.campaignId);

  const out: AdCampaignDayStats[] = [];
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
    out.push({ campaignId: row.campaignId, impressions: row.impressions, clicks, ctr });
  }
  return out;
}

/** Все тенанты для платформенной агрегации (SUPER_ADMIN). */
export async function listAllTenants(): Promise<{ id: string; slug: string }[]> {
  return db.select({ id: tenants.id, slug: tenants.slug }).from(tenants);
}