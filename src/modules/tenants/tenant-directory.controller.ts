import { Controller, Get, Query } from '@nestjs/common';
import { Public } from '../../common/decorators/public.decorator';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { TenantDirectoryService } from './tenant-directory.service';
import { directoryQuerySchema, type DirectoryQueryDto } from './dto/tenants.dto';

/**
 * Публичный каталог точек для гостевого выбора (без авторизации и без
 * X-Tenant-Slug). Намеренно вынесен на корневой префикс `/tenants`, а не
 * `/tenant/directory`: TenantResolutionMiddleware требует тенант для всех
 * путей `/tenant/*` ещё до контроллера.
 *
 * GET /tenants            — активные точки (каталог)
 * GET /tenants?popular=true — популярные по заказам 30d
 * GET /tenants?q=...       — поиск по названию/слагу/адресу
 */
@Controller('tenants')
export class TenantDirectoryController {
  constructor(private readonly directory: TenantDirectoryService) {}

  @Public()
  @Get()
  async list(
    @Query(zodPipe({ query: directoryQuerySchema })) query: DirectoryQueryDto,
  ) {
    return this.directory.directory(query);
  }
}
