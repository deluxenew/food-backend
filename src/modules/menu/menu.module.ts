import { Module } from '@nestjs/common';
import { AdminMenuController, PublicMenuController } from './menu.controller';
import { MenuService } from './menu.service';

@Module({
  controllers: [PublicMenuController, AdminMenuController],
  providers: [MenuService],
  exports: [MenuService],
})
export class MenuModule {}