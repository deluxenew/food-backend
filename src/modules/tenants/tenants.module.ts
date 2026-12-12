import { Module } from '@nestjs/common';
import {
  PlatformAuditController,
  PlatformSubscriptionsController,
  PlatformTenantsController,
  TenantPublicController,
  TenantSettingsController,
} from './tenants.controller';
import { TenantsService } from './tenants.service';
import { TenantsRepository } from './tenants.repository';

@Module({
  controllers: [PlatformTenantsController, PlatformAuditController, PlatformSubscriptionsController, TenantPublicController, TenantSettingsController],
  providers: [TenantsService, TenantsRepository],
  exports: [TenantsService],
})
export class TenantsModule {}