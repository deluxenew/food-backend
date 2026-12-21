/**
 * B-SA4 unit: чистый модуль статистики кампаний — CTR (процент, округление
 * до 2 знаков, нулевые показы → 0) и сборка строк по всем кампаниям
 * (нулевые события → 0/0/0, чужие счётчики не смешиваются).
 * Поведение на реальной БД (агрегат GROUP BY, каскады удаления) покрыто
 * e2e test/e2e/platform-ads.e2e-spec.ts.
 */
import { describe, expect, it } from 'vitest';
import { buildCampaignStats, calcCtr } from './ads-stats';

describe('B-SA4: статистика кампаний (чистый модуль)', () => {
  it('calcCtr: процент с округлением до 2 знаков; показы 0 → 0', () => {
    expect(calcCtr(0, 0)).toBe(0);
    expect(calcCtr(0, 5)).toBe(0);
    expect(calcCtr(4, 1)).toBe(25);
    expect(calcCtr(3, 1)).toBe(33.33);
    expect(calcCtr(7, 2)).toBe(28.57);
    expect(calcCtr(8, 3)).toBe(37.5);
    expect(calcCtr(3, 2)).toBe(66.67);
  });

  it('buildCampaignStats: все кампании, нулевые события → 0/0/0', () => {
    const rows = buildCampaignStats(
      ['c1', 'c2'],
      [{ campaignId: 'c1', count: 4 }],
      [{ campaignId: 'c1', count: 1 }],
    );
    expect(rows).toEqual([
      { campaignId: 'c1', impressions: 4, clicks: 1, ctr: 25 },
      { campaignId: 'c2', impressions: 0, clicks: 0, ctr: 0 },
    ]);
  });

  it('buildCampaignStats: счётчики чужих кампаний не смешиваются', () => {
    const rows = buildCampaignStats(['c1'], [{ campaignId: 'cx', count: 10 }], [{ campaignId: 'cx', count: 5 }]);
    expect(rows).toEqual([{ campaignId: 'c1', impressions: 0, clicks: 0, ctr: 0 }]);
  });

  it('buildCampaignStats: пустой список кампаний → пустой массив', () => {
    expect(buildCampaignStats([], [], [])).toEqual([]);
  });
});