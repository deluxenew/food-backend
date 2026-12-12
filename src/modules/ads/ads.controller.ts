import { Body, Controller, Get, Param, Post, Put, Query } from '@nestjs/common';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { RequireFeature } from '../../common/decorators/require-feature.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { requireTenantId } from '../../common/tenant-required';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { AdsService } from './ads.service';
import {
  activeAdsQuerySchema,
  campaignCreateSchema,
  campaignUpdateSchema,
  creativeCreateSchema,
  trackClickSchema,
  trackImpressionSchema,
  type ActiveAdsQuery,
  type CampaignCreateDto,
  type CampaignUpdateDto,
  type CreativeCreateDto,
  type TrackClickDto,
  type TrackImpressionDto,
} from './dto/ads.dto';

/** Витрина: активная реклама по плейсменту (публично). */
@Controller('ads')
export class AdsController {
  constructor(private readonly ads: AdsService) {}

  @Public()
  @Get()
  async active(@CurrentTenant() tenant: { id: string } | undefined, @Query(zodPipe({ query: activeAdsQuerySchema })) query: ActiveAdsQuery) {
    return this.ads.activeAds(requireTenantId(tenant), query);
  }

  @Public()
  @Post('impressions')
  async impression(@CurrentTenant() tenant: { id: string } | undefined, @Body(zodPipe({ body: trackImpressionSchema })) dto: TrackImpressionDto) {
    await this.ads.trackImpression(requireTenantId(tenant), dto, dto.sessionId);
    return { ok: true };
  }

  @Public()
  @Post('clicks')
  async click(@CurrentTenant() tenant: { id: string } | undefined, @Body(zodPipe({ body: trackClickSchema })) dto: TrackClickDto) {
    await this.ads.trackClick(requireTenantId(tenant), dto, dto.sessionId);
    return { ok: true };
  }
}

/** Платформа: CRUD рекламных кампаний (глобальные + тенантные). */
@Controller('platform/ads')
@Roles('SUPER_ADMIN')
export class PlatformAdsController {
  constructor(private readonly ads: AdsService) {}

  @Get()
  async list() {
    return this.ads.listCampaigns();
  }

  @Post()
  async create(@Body(zodPipe({ body: campaignCreateSchema })) dto: CampaignCreateDto) {
    return this.ads.createCampaign(dto);
  }

  @Put(':id')
  async update(@Param('id') id: string, @Body(zodPipe({ body: campaignUpdateSchema })) dto: CampaignUpdateDto) {
    return this.ads.updateCampaign(id, dto);
  }

  @Post(':id/creatives')
  async addCreative(@Param('id') id: string, @Body(zodPipe({ body: creativeCreateSchema })) dto: CreativeCreateDto) {
    return this.ads.addCreative(id, dto);
  }
}

/** Тенант: собственная реклама (фича плана BUSINESS+). */
@Controller('tenant/ads')
@Roles('TENANT_OWNER', 'MANAGER')
@RequireFeature('ads')
export class TenantAdsController {
  constructor(private readonly ads: AdsService) {}

  @Get()
  async list(@CurrentTenant() tenant: { id: string } | undefined) {
    const tenantId = requireTenantId(tenant);
    const all = await this.ads.listCampaigns();
    return all.filter((c) => c.tenantId === tenantId);
  }
}