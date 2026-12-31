import { Controller, Get, Query } from '@nestjs/common';
import { Public } from '../../common/decorators/public.decorator';
import { GeoService } from './geo.service';

/** Публичные геоподсказки (без tenant-контекста и авторизации). */
@Controller('geo')
export class GeoController {
  constructor(private readonly geo: GeoService) {}

  @Public()
  @Get('autocomplete')
  autocomplete(@Query('q') q?: string, @Query('limit') limit?: string) {
    return this.geo.autocomplete(q ?? '', limit ? Number(limit) : 5);
  }
}
