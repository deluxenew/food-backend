import { Module } from '@nestjs/common';
import { StorageModule } from '../../common/storage/storage.module';
import { FilesService } from './files.service';
import { TenantFilesController } from './tenant-files.controller';

/**
 * Файлы тенанта: контроллер → FilesService → StorageProvider (DI-токен
 * STORAGE_PROVIDER из StorageModule). Прямых импортов провайдера в контроллере
 * нет — арх-правило storage-boundary.
 * FilesService экспортируется: фазы 3–5 (меню/аватары/квота) переиспользуют его.
 */
@Module({
  imports: [StorageModule],
  controllers: [TenantFilesController],
  providers: [FilesService],
  exports: [FilesService],
})
export class FilesModule {}