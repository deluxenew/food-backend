import { Body, Controller, Get, Param, Patch, Post, Put } from '@nestjs/common';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { requireTenantId } from '../../common/tenant-required';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { MenuService } from './menu.service';
import {
  availabilitySchema,
  categoryCreateSchema,
  categoryPatchSchema,
  modifierCreateSchema,
  modifierOptionCreateSchema,
  productCreateSchema,
  productPatchSchema,
  type AvailabilityDto,
  type CategoryCreateDto,
  type CategoryPatchDto,
  type ModifierCreateDto,
  type ModifierOptionCreateDto,
  type ProductCreateDto,
  type ProductPatchDto,
} from './dto/menu.dto';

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
  constructor(private readonly menu: MenuService) {}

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

  @Get('products')
  async listProducts(@CurrentTenant() tenant: { id: string } | undefined) {
    return this.menu.listProducts(requireId(tenant));
  }

  @Post('products')
  async createProduct(@CurrentTenant() tenant: { id: string } | undefined, @Body(zodPipe({ body: productCreateSchema })) dto: ProductCreateDto) {
    return this.menu.createProduct(requireId(tenant), dto);
  }

  @Patch('products/:id')
  async updateProduct(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id') id: string,
    @Body(zodPipe({ body: productPatchSchema })) dto: ProductPatchDto,
  ) {
    return this.menu.updateProduct(requireId(tenant), id, dto);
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

  @Post('modifiers/:id/options')
  async createModifierOption(
    @CurrentTenant() tenant: { id: string } | undefined,
    @Param('id') modifierId: string,
    @Body(zodPipe({ body: modifierOptionCreateSchema })) dto: ModifierOptionCreateDto,
  ) {
    return this.menu.createModifierOption(requireId(tenant), modifierId, dto);
  }
}

function requireId(tenant: { id: string } | undefined): string {
  return requireTenantId(tenant);
}