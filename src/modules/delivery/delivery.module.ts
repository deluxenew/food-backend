import { Module } from '@nestjs/common';
import { CourierController, CourierDirectoryController, DeliveryController } from './delivery.controller';
import { DeliveryService } from './delivery.service';

@Module({
  controllers: [DeliveryController, CourierDirectoryController, CourierController],
  providers: [DeliveryService],
  exports: [DeliveryService],
})
export class DeliveryModule {}