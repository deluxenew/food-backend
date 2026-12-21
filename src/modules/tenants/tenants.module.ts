import { Module } from '@nestjs/common';
import {
  PlatformAuditController,
  PlatformInvoicesController,
  PlatformSubscriptionsController,
  PlatformTenantsController,
  TenantPublicController,
  TenantSettingsController,
} from './tenants.controller';
import { TenantsService } from './tenants.service';
import { TenantsRepository } from './tenants.repository';

@Module({
  controllers: [
    PlatformTenantsController,
    PlatformAuditController,
    PlatformSubscriptionsController,
    PlatformInvoicesController,
    TenantPublicController,
    TenantSettingsController,
  ],
  providers: [TenantsService, TenantsRepository],
  exports: [TenantsService],
})
export class TenantsModule {}