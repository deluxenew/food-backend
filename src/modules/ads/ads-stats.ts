/**
 * B-SA4: сборка платформенной статистики кампаний (показы/клики/CTR).
 * Счётчики приходят из GROUP BY-агрегатов ad_impressions/ad_clicks;
 * сборка строк и округление CTR — чистые функции (unit-тесты),
 * поведение на реальной БД покрыто test/e2e/platform-ads.e2e-spec.ts.
 */

/** Строка статистики кампании. */
export interface CampaignStatsRow {
  campaignId: string;
  impressions: number;
  clicks: number;
  /** CTR-процент = clicks/impressions*100, округление до 2 знаков; 0 при показах 0. */
  ctr: number;
}

/** CTR-процент: округление до 2 знаков; показы 0 → 0. */
export function calcCtr(impressions: number, clicks: number): number {
  if (impressions <= 0) return 0;
  return Math.round((clicks / impressions) * 10_000) / 100;
}

/**
 * Статистика по ВСЕМ кампаниям (включая нулевые): кампания без событий → 0/0/0.
 * Счётчики чужих кампаний не смешиваются (join по campaignId).
 */
export function buildCampaignStats(
  campaignIds: readonly string[],
  impressions: ReadonlyArray<{ campaignId: string; count: number }>,
  clicks: ReadonlyArray<{ campaignId: string; count: number }>,
): CampaignStatsRow[] {
  const impressionsByCampaign = new Map(impressions.map((row) => [row.campaignId, row.count]));
  const clicksByCampaign = new Map(clicks.map((row) => [row.campaignId, row.count]));
  return campaignIds.map((campaignId) => {
    const impressionsCount = impressionsByCampaign.get(campaignId) ?? 0;
    const clicksCount = clicksByCampaign.get(campaignId) ?? 0;
    return { campaignId, impressions: impressionsCount, clicks: clicksCount, ctr: calcCtr(impressionsCount, clicksCount) };
  });
}