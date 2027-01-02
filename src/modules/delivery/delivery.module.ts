import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module';
import { AuthModule } from '../auth/auth.module';
import { TenantsModule } from '../tenants/tenants.module';
import { CourierRegistrationController } from './courier-registration.controller';
import { CourierController, CourierDirectoryController, DeliveryController, OrderRatingController } from './delivery.controller';
import { DeliveryService } from './delivery.service';

@Module({
  // AuthModule — PasswordService/TokensService/UsersRepository для саморегистрации
  // курьера (K1); TenantsModule — резолв тенанта по slug в публичном register.
  imports: [RealtimeModule, AuthModule, TenantsModule],
  controllers: [
    CourierRegistrationController,
    DeliveryController,
    CourierDirectoryController,
    CourierController,
    OrderRatingController,
  ],
  providers: [DeliveryService],
  exports: [DeliveryService],
})
export class DeliveryModule {}
