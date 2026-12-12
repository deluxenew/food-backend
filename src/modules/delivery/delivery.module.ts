import { Module } from '@nestjs/common';
import { CourierController, DeliveryController } from './delivery.controller';
import { DeliveryService } from './delivery.service';

@Module({
  controllers: [DeliveryController, CourierController],
  providers: [DeliveryService],
  exports: [DeliveryService],
})
export class DeliveryModule {}