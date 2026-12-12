import { Module } from '@nestjs/common';
import { PlatformTenantsController, TenantSettingsController } from './tenants.controller';
import { TenantsService } from './tenants.service';
import { TenantsRepository } from './tenants.repository';

@Module({
  controllers: [PlatformTenantsController, TenantSettingsController],
  providers: [TenantsService, TenantsRepository],
  exports: [TenantsService],
})
export class TenantsModule {}