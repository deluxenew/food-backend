import { Module } from '@nestjs/common';
import { AdminMenuController, PublicMenuController } from './menu.controller';
import { MenuService } from './menu.service';
import { MenuUploadService } from './menu-upload.service';

@Module({
  controllers: [PublicMenuController, AdminMenuController],
  providers: [MenuService, MenuUploadService],
  exports: [MenuService],
})
export class MenuModule {}