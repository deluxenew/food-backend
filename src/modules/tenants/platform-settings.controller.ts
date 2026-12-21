import { Body, Controller, Delete, Get, Param, Patch } from '@nestjs/common';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { PlatformSettingsService } from './platform-settings.service';
import { settingKeySchema, settingValueBodySchema, type SettingValueBodyDto } from './dto/platform-settings.dto';

/** Глобальные настройки платформы (SUPER_ADMIN, B-SA3). */
@Controller('platform/settings')
@Roles('SUPER_ADMIN')
export class PlatformSettingsController {
  constructor(private readonly settings: PlatformSettingsService) {}

  @Get()
  async list() {
    return this.settings.list();
  }

  @Get(':key')
  async get(@Param('key', zodPipe({ param: settingKeySchema })) key: string) {
    return this.settings.get(key);
  }

  /** Upsert: значение валидируется реестром по ключу; неизвестный ключ → 422. */
  @Patch(':key')
  async setValue(
    @Param('key', zodPipe({ param: settingKeySchema })) key: string,
    @CurrentUser() actor: { id: string },
    @Body(zodPipe({ body: settingValueBodySchema })) dto: SettingValueBodyDto,
  ) {
    return this.settings.setValue(key, dto.value, actor.id);
  }

  @Delete(':key')
  async remove(@Param('key', zodPipe({ param: settingKeySchema })) key: string) {
    return this.settings.remove(key);
  }
}