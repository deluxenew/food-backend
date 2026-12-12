import { Injectable } from '@nestjs/common';
import { and, asc, desc, eq, isNull, or } from 'drizzle-orm';
import { db } from '../../database/connection';
import { redis } from '../../database/redis';
import { adCampaigns } from '../../database/schema/public/ad-campaigns';
import { adCreatives } from '../../database/schema/public/ad-creatives';
import { adImpressions } from '../../database/schema/public/ad-impressions';
import { adClicks } from '../../database/schema/public/ad-clicks';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import type { ActiveAdsQuery, CampaignCreateDto, CampaignUpdateDto, CreativeCreateDto, TrackClickDto, TrackImpressionDto } from './dto/ads.dto';

/** Частотный кап: показов креатива на сессию за час. */
const CAP_PER_SESSION_PER_HOUR = 3;
const CAP_TTL_SECONDS = 3600;

export interface AdResponse {
  campaignId: string;
  creativeId: string;
  title: string;
  description: string | null;
  imageUrl: string | null;
  ctaText: string | null;
  ctaUrl: string | null;
}

@Injectable()
export class AdsService {
  /**
   * Активная реклама для витрины: глобальные кампании + кампании тенанта,
   * фильтр по placement/окнам/таргетингу, частотный кап через Redis.
   */
  async activeAds(tenantId: string, query: ActiveAdsQuery): Promise<AdResponse[]> {
    const rows = await db
      .select({
        campaignId: adCampaigns.id,
        creativeId: adCreatives.id,
        title: adCreatives.title,
        description: adCreatives.description,
        imageUrl: adCreatives.imageUrl,
        ctaText: adCreatives.ctaText,
        ctaUrl: adCreatives.ctaUrl,
        priority: adCampaigns.priority,
        startsAt: adCampaigns.startsAt,
        endsAt: adCampaigns.endsAt,
        targeting: adCampaigns.targeting,
      })
      .from(adCampaigns)
      .innerJoin(adCreatives, eq(adCreatives.campaignId, adCampaigns.id))
      .where(
        and(
          eq(adCampaigns.isActive, true),
          eq(adCampaigns.placement, query.placement),
          or(isNull(adCampaigns.tenantId), eq(adCampaigns.tenantId, tenantId)),
        ),
      )
      .orderBy(desc(adCampaigns.priority), asc(adCreatives.sortOrder));

    const now = Date.now();
    const result: AdResponse[] = [];
    for (const row of rows) {
      if (row.startsAt && row.startsAt.getTime() > now) continue;
      if (row.endsAt && row.endsAt.getTime() < now) continue;
      if (!matchesTargeting(row.targeting, query)) continue;

      // Частотный кап: не больше CAP показов креатива на сессию в час.
      const capKey = `ad:cap:${query.sessionId}:${row.creativeId}`;
      const shown = await redis.get(capKey);
      if (shown !== null && Number(shown) >= CAP_PER_SESSION_PER_HOUR) continue;

      result.push({
        campaignId: row.campaignId,
        creativeId: row.creativeId,
        title: row.title,
        description: row.description,
        imageUrl: row.imageUrl,
        ctaText: row.ctaText,
        ctaUrl: row.ctaUrl,
      });
      await redis.incr(capKey);
      if (shown === null) await redis.expire(capKey, CAP_TTL_SECONDS);
    }
    return result;
  }

  /** Зафиксировать показ (после кап-фильтра) и увеличить счётчики. */
  async trackImpression(tenantId: string, dto: TrackImpressionDto, sessionId: string): Promise<void> {
    const creative = await this.findCreativeWithCampaign(dto.creativeId, tenantId);
    await db.insert(adImpressions).values({
      creativeId: creative.id,
      campaignId: creative.campaignId,
      tenantId,
      sessionId,
    });
  }

  /** Зафиксировать клик + записать в adClicks. */
  async trackClick(tenantId: string, dto: TrackClickDto, sessionId: string): Promise<void> {
    const creative = await this.findCreativeWithCampaign(dto.creativeId, tenantId);
    await db.insert(adClicks).values({
      creativeId: creative.id,
      campaignId: creative.campaignId,
      tenantId,
      sessionId,
    });
  }

  // ---- CRUD кампаний (платформа) ----

  async listCampaigns(): Promise<Array<typeof adCampaigns.$inferSelect>> {
    return db.select().from(adCampaigns).orderBy(desc(adCampaigns.createdAt));
  }

  async createCampaign(dto: CampaignCreateDto): Promise<typeof adCampaigns.$inferSelect> {
    const [row] = await db
      .insert(adCampaigns)
      .values({
        tenantId: dto.tenantId ?? null,
        name: dto.name,
        type: dto.type,
        placement: dto.placement,
        targeting: dto.targeting ?? {},
        startsAt: dto.startsAt ? new Date(dto.startsAt) : null,
        endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
        isActive: dto.isActive ?? true,
        priority: dto.priority ?? 0,
      })
      .returning();
    return row!;
  }

  async updateCampaign(id: string, dto: CampaignUpdateDto): Promise<typeof adCampaigns.$inferSelect> {
    const [row] = await db
      .update(adCampaigns)
      .set({
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.type !== undefined ? { type: dto.type } : {}),
        ...(dto.placement !== undefined ? { placement: dto.placement } : {}),
        ...(dto.targeting !== undefined ? { targeting: dto.targeting } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        ...(dto.priority !== undefined ? { priority: dto.priority } : {}),
        updatedAt: new Date(),
      })
      .where(eq(adCampaigns.id, id))
      .returning();
    if (!row) throw new AppError(ErrorCode.NOT_FOUND, 'Кампания не найдена');
    return row;
  }

  async addCreative(campaignId: string, dto: CreativeCreateDto): Promise<typeof adCreatives.$inferSelect> {
    const [campaign] = await db.select({ id: adCampaigns.id }).from(adCampaigns).where(eq(adCampaigns.id, campaignId)).limit(1);
    if (!campaign) throw new AppError(ErrorCode.NOT_FOUND, 'Кампания не найдена');
    const [row] = await db
      .insert(adCreatives)
      .values({
        campaignId,
        title: dto.title,
        description: dto.description ?? null,
        imageUrl: dto.imageUrl ?? null,
        ctaText: dto.ctaText ?? null,
        ctaUrl: dto.ctaUrl ?? null,
        sortOrder: dto.sortOrder ?? 0,
      })
      .returning();
    return row!;
  }

  private async findCreativeWithCampaign(creativeId: string, tenantId: string) {
    const [creative] = await db
      .select({ id: adCreatives.id, campaignId: adCreatives.campaignId })
      .from(adCreatives)
      .where(eq(adCreatives.id, creativeId))
      .limit(1);
    if (!creative) throw new AppError(ErrorCode.NOT_FOUND, 'Креатив не найден');

    // Креатив должен относиться к кампании этого тенанта или быть глобальным.
    const [campaign] = await db
      .select({ id: adCampaigns.id, tenantId: adCampaigns.tenantId })
      .from(adCampaigns)
      .where(eq(adCampaigns.id, creative.campaignId))
      .limit(1);
    if (!campaign || (campaign.tenantId !== null && campaign.tenantId !== tenantId)) {
      throw new AppError(ErrorCode.FORBIDDEN, 'Креатив не относится к этой точке');
    }
    return creative;
  }
}

/** Таргетинг-фильтр: orderType ∈ targeting.orderTypes (если задан). */
function matchesTargeting(targeting: unknown, query: ActiveAdsQuery): boolean {
  if (!targeting || typeof targeting !== 'object') return true;
  const orderTypes = (targeting as { orderTypes?: unknown }).orderTypes;
  if (Array.isArray(orderTypes) && orderTypes.length > 0 && query.orderType) {
    return orderTypes.includes(query.orderType);
  }
  return true;
}