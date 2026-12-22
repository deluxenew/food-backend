import {
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import multer from 'multer';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { requireTenantId } from '../../common/tenant-required';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { FilesService } from './files.service';
import {
  fileUploadQuerySchema,
  fileListQuerySchema,
  type FileListQueryDto,
  type FileUploadQueryDto,
} from './dto/files.dto';

/**
 * Менеджер файлов тенанта (TENANT_OWNER / MANAGER).
 * Multipart-загрузка: memoryStorage (pure JS), лимит 5 МБ — тот же
 * interceptor-паттерн, что у POST /admin/menu/uploads.
 * Категория передаётся query-параметром (?category=menu|avatar|logo|banner|other),
 * валидация — zodPipe (query).
 * Порядок роутов: 'usage' объявлен ДО ':id' (Nest матчит по порядку объявления).
 */
const uploadFileInterceptor = FileInterceptor('file', {
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

@Controller('tenant/files')
@Roles('TENANT_OWNER', 'MANAGER')
export class TenantFilesController {
  constructor(private readonly files: FilesService) {}

  @Get()
  async list(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Query(zodPipe({ query: fileListQuerySchema })) query: FileListQueryDto,
  ) {
    return this.files.list(requireTenantId(tenant), query.category);
  }

  @Get('usage')
  async usage(@CurrentTenant() tenant: { id: string } | undefined) {
    return this.files.getUsage(requireTenantId(tenant));
  }

  @Get(':id')
  async get(@CurrentTenant() tenant: { id: string } | undefined, @Param('id') id: string) {
    return this.files.getById(requireTenantId(tenant), id);
  }

  /** Загрузка: multipart-поле "file" + query ?category=… → 201 реестр-запись. */
  @Post('upload')
  @UseInterceptors(uploadFileInterceptor)
  async upload(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Query(zodPipe({ query: fileUploadQuerySchema })) query: FileUploadQueryDto,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    return this.files.upload(requireTenantId(tenant), query.category, file, file?.originalname);
  }

  @Delete(':id')
  async remove(@CurrentTenant() tenant: { id: string } | undefined, @Param('id') id: string) {
    await this.files.softDelete(requireTenantId(tenant), id);
    return { deleted: true };
  }
}