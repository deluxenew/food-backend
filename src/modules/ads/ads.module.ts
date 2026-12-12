import { Module } from '@nestjs/common';
import { AdsController, PlatformAdsController, TenantAdsController } from './ads.controller';
import { AdsService } from './ads.service';

@Module({
  controllers: [AdsController, PlatformAdsController, TenantAdsController],
  providers: [AdsService],
  exports: [AdsService],
})
export class AdsModule {}