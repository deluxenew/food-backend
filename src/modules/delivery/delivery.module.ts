import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module';
import { CourierController, CourierDirectoryController, DeliveryController, OrderRatingController } from './delivery.controller';
import { DeliveryService } from './delivery.service';

@Module({
  imports: [RealtimeModule],
  controllers: [DeliveryController, CourierDirectoryController, CourierController, OrderRatingController],
  providers: [DeliveryService],
  exports: [DeliveryService],
})
export class DeliveryModule {}