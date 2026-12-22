import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import multer from 'multer';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { requireTenantId } from '../../common/tenant-required';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { MenuService } from './menu.service';
import { FilesService } from '../files/files.service';
import {
  availabilitySchema,
  categoryCreateSchema,
  categoryPatchSchema,
  modifierCreateSchema,
  modifierOptionCreateSchema,
  modifierOptionPatchSchema,
  modifierPatchSchema,
  productCreateSchema,
  productPatchSchema,
  type AvailabilityDto,
  type CategoryCreateDto,
  type CategoryPatchDto,
  type ModifierCreateDto,
  type ModifierOptionCreateDto,
  type ModifierOptionPatchDto,
  type ModifierPatchDto,
  type ProductCreateDto,
  type ProductPatchDto,
} from './dto/menu.dto';

/**
 * Multipart-загрузка фото: memoryStorage (pure JS), лимит 5 МБ.
 * MulterError LIMIT_FILE_SIZE маппится в 413 FILE_TOO_LARGE в GlobalExceptionFilter.
 */
const uploadPhotoInterceptor = FileInterceptor('file', {
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

/** Публичное меню точки (без авторизации; тенант резолвится middleware). */
@Controller('menu')
export class PublicMenuController {
  constructor(private readonly menu: MenuService) {}

  @Public()
  @Get()
  async getMenu(@CurrentTenant() tenant: { id: string } | undefined) {
    return this.menu.getMenu(requireId(tenant));
  }
}

/** Админ-управление меню (TENANT_OWNER / MANAGER). */
@Controller('admin/menu')
@Roles('TENANT_OWNER', 'MANAGER')
export class AdminMenuController {
  constructor(
    private readonly menu: MenuService,
    private readonly files: FilesService,
  ) {}

  @Get('categories')
  async listCategories(@CurrentTenant() tenant: { id: string } | undefined) {
    return this.menu.listCategories(requireId(tenant));
  }

  @Post('categories')
  async createCategory(@CurrentTenant() tenant: { id: string } | undefined, @Body(zodPipe({ body: categoryCreateSchema })) dto: CategoryCreateDto) {
    return this.menu.createCategory(requireId(tenant), dto);
  }

  @Patch('categories/:id')
  async updateCategory(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id') id: string,
    @Body(zodPipe({ body: categoryPatchSchema })) dto: CategoryPatchDto,
  ) {
    return this.menu.updateCategory(requireId(tenant), id, dto);
  }

  @Delete('categories/:id')
  async deleteCategory(@CurrentTenant() tenant: { id: string } | undefined, @Param('id') id: string) {
    return this.menu.deleteCategory(requireId(tenant), id);
  }

  @Get('products')
  async listProducts(@CurrentTenant() tenant: { id: string } | undefined) {
    return this.menu.listProducts(requireId(tenant));
  }

  @Post('products')
  async createProduct(@CurrentTenant() tenant: { id: string } | undefined, @Body(zodPipe({ body: productCreateSchema })) dto: ProductCreateDto) {
    return this.menu.createProduct(requireId(tenant), dto);
  }

  @Get('products/:id')
  async getProduct(@CurrentTenant() tenant: { id: string } | undefined, @Param('id') id: string) {
    return this.menu.getProduct(requireId(tenant), id);
  }

  @Patch('products/:id')
  async updateProduct(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id') id: string,
    @Body(zodPipe({ body: productPatchSchema })) dto: ProductPatchDto,
  ) {
    return this.menu.updateProduct(requireId(tenant), id, dto);
  }

  @Delete('products/:id')
  async deleteProduct(@CurrentTenant() tenant: { id: string } | undefined, @Param('id') id: string) {
    return this.menu.deleteProduct(requireId(tenant), id);
  }

  @Put('products/:id/availability')
  async setAvailability(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id') id: string,
    @Body(zodPipe({ body: availabilitySchema })) dto: AvailabilityDto,
  ) {
    return this.menu.setAvailability(requireId(tenant), id, dto.isAvailable);
  }

  @Post('products/:id/modifiers')
  async createModifier(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id') productId: string,
    @Body(zodPipe({ body: modifierCreateSchema })) dto: ModifierCreateDto,
  ) {
    return this.menu.createModifier(requireId(tenant), productId, dto);
  }

  @Patch('modifiers/:id')
  async updateModifier(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id') id: string,
    @Body(zodPipe({ body: modifierPatchSchema })) dto: ModifierPatchDto,
  ) {
    return this.menu.updateModifier(requireId(tenant), id, dto);
  }

  @Delete('modifiers/:id')
  async deleteModifier(@CurrentTenant() tenant: { id: string } | undefined, @Param('id') id: string) {
    return this.menu.deleteModifier(requireId(tenant), id);
  }

  @Post('modifiers/:id/options')
  async createModifierOption(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id') modifierId: string,
    @Body(zodPipe({ body: modifierOptionCreateSchema })) dto: ModifierOptionCreateDto,
  ) {
    return this.menu.createModifierOption(requireId(tenant), modifierId, dto);
  }

  @Patch('modifiers/:modifierId/options/:optionId')
  async updateModifierOption(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('modifierId') modifierId: string,
    @Param('optionId') optionId: string,
    @Body(zodPipe({ body: modifierOptionPatchSchema })) dto: ModifierOptionPatchDto,
  ) {
    return this.menu.updateModifierOption(requireId(tenant), modifierId, optionId, dto);
  }

  @Delete('modifiers/:modifierId/options/:optionId')
  async deleteModifierOption(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('modifierId') modifierId: string,
    @Param('optionId') optionId: string,
  ) {
    return this.menu.deleteModifierOption(requireId(tenant), modifierId, optionId);
  }

  /**
   * Загрузка фото меню: multipart-поле "file", jpeg/png/webp, до 5 МБ.
   * Фаза 3: через FilesService (category 'menu') — объект в провайдере
   * хранилища + запись реестра. Ответ — запись реестра `{id, category, url, …}`;
   * `id` используется как `imageId` в POST/PATCH /admin/menu/products.
   */
  @Post('uploads')
  @UseInterceptors(uploadPhotoInterceptor)
  async uploadPhoto(
    @CurrentTenant() tenant: { id: string } | undefined,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    return this.files.upload(requireId(tenant), 'menu', file, file?.originalname);
  }
}

function requireId(tenant: { id: string } | undefined): string {
  return requireTenantId(tenant);
}