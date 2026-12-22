import { Module } from '@nestjs/common';
import { FilesModule } from '../files/files.module';
import { AdminMenuController, PublicMenuController } from './menu.controller';
import { MenuService } from './menu.service';

/**
 * MenuModule → FilesModule (DI FilesService): uploads фото меню пишутся
 * через реестр файлов тенанта (category 'menu'), imageId товара резолвится
 * в imageUrl в той же транзакции. MenuUploadService (диск напрямую) удалён —
 * фаза 3 «Файлы в облаке».
 */
@Module({
  imports: [FilesModule],
  controllers: [PublicMenuController, AdminMenuController],
  providers: [MenuService],
  exports: [MenuService],
})
export class MenuModule {}