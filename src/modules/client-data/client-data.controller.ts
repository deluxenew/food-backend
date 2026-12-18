import { Body, Controller, Delete, Get, Param, Post, Patch } from '@nestjs/common';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { requireTenantId } from '../../common/tenant-required';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { ClientDataService } from './client-data.service';
import { addressSchema, favoriteBodySchema, type AddressDto, type FavoriteBodyDto } from './dto/client-data.dto';

/** Избранное и адреса — только CUSTOMER, только своя карточка. */
@Controller('client')
@Roles('CUSTOMER')
export class ClientDataController {
  constructor(private readonly clientData: ClientDataService) {}

  private user(user: { id: string } | undefined): string {
    if (!user?.id) throw new AppError(ErrorCode.UNAUTHORIZED, 'Требуется авторизация');
    return user.id;
  }

  @Get('favorites')
  async favorites(@CurrentTenant() tenant: { id: string } | undefined, @CurrentUser() user: { id: string } | undefined) {
    return this.clientData.listFavorites(requireTenantId(tenant), this.user(user));
  }

  @Post('favorites')
  async addFavorite(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string } | undefined,
    @Body(zodPipe({ body: favoriteBodySchema })) dto: FavoriteBodyDto,
  ) {
    return this.clientData.addFavorite(requireTenantId(tenant), this.user(user), dto.productId);
  }

  @Delete('favorites/:productId')
  async removeFavorite(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string } | undefined,
    @Param('productId') productId: string,
  ) {
    return this.clientData.removeFavorite(requireTenantId(tenant), this.user(user), productId);
  }

  @Get('addresses')
  async addresses(@CurrentTenant() tenant: { id: string } | undefined, @CurrentUser() user: { id: string } | undefined) {
    return this.clientData.listAddresses(requireTenantId(tenant), this.user(user));
  }

  @Post('addresses')
  async addAddress(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string } | undefined,
    @Body(zodPipe({ body: addressSchema })) dto: AddressDto,
  ) {
    return this.clientData.addAddress(requireTenantId(tenant), this.user(user), dto);
  }

  @Patch('addresses/:id')
  async updateAddress(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string } | undefined,
    @Param('id') id: string,
    @Body(zodPipe({ body: addressSchema })) dto: AddressDto,
  ) {
    return this.clientData.updateAddress(requireTenantId(tenant), this.user(user), id, dto);
  }

  @Delete('addresses/:id')
  async removeAddress(
    @CurrentTenant() tenant: { id: string } | undefined,
    @CurrentUser() user: { id: string } | undefined,
    @Param('id') id: string,
  ) {
    return this.clientData.removeAddress(requireTenantId(tenant), this.user(user), id);
  }
}
