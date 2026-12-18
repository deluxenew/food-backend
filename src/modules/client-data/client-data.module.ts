import { Module } from '@nestjs/common';
import { ClientDataController } from './client-data.controller';
import { ClientDataService } from './client-data.service';

@Module({
  controllers: [ClientDataController],
  providers: [ClientDataService],
  exports: [ClientDataService],
})
export class ClientDataModule {}
