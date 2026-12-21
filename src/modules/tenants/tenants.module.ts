import { Module } from '@nestjs/common';
import {
  PlatformAuditController,
  PlatformInvoicesController,
  PlatformSubscriptionsController,
  PlatformTenantsController,
  TenantPublicController,
  TenantSettingsController,
} from './tenants.controller';
import { PlatformSettingsController } from './platform-settings.controller';
import { PlatformSettingsService } from './platform-settings.service';
import { TenantsService } from './tenants.service';
import { TenantsRepository } from './tenants.repository';

@Module({
  controllers: [
    PlatformTenantsController,
    PlatformAuditController,
    PlatformSubscriptionsController,
    PlatformInvoicesController,
    PlatformSettingsController,
    TenantPublicController,
    TenantSettingsController,
  ],
  providers: [TenantsService, TenantsRepository, PlatformSettingsService],
  exports: [TenantsService],
})
export class TenantsModule {}