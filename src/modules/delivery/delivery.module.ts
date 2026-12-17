import { Module } from '@nestjs/common';
import { CourierController, CourierDirectoryController, DeliveryController, OrderRatingController } from './delivery.controller';
import { DeliveryService } from './delivery.service';

@Module({
  controllers: [DeliveryController, CourierDirectoryController, CourierController, OrderRatingController],
  providers: [DeliveryService],
  exports: [DeliveryService],
})
export class DeliveryModule {}