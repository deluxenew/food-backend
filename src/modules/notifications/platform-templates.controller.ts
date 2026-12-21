import { Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import { Roles } from '../../common/decorators/roles.decorator';
import { zodPipe } from '../../common/pipes/zod-validation.pipe';
import { PlatformTemplatesService } from './platform-templates.service';
import {
  templateCreateSchema,
  templateIdParamSchema,
  templateUpdateSchema,
  type TemplateCreateDto,
  type TemplateUpdateDto,
} from './dto/platform-templates.dto';

/** Платформа: CRUD шаблонов уведомлений (SUPER_ADMIN, B-SA4′). */
@Controller('platform/notification-templates')
@Roles('SUPER_ADMIN')
export class PlatformTemplatesController {
  constructor(private readonly templates: PlatformTemplatesService) {}

  @Get()
  async list() {
    return this.templates.list();
  }

  @Get(':id')
  async get(@Param('id', zodPipe({ param: templateIdParamSchema })) id: string) {
    return this.templates.get(id);
  }

  @Post()
  async create(@Body(zodPipe({ body: templateCreateSchema })) dto: TemplateCreateDto) {
    return this.templates.create(dto);
  }

  @Patch(':id')
  async update(
    @Param('id', zodPipe({ param: templateIdParamSchema })) id: string,
    @Body(zodPipe({ body: templateUpdateSchema })) dto: TemplateUpdateDto,
  ) {
    return this.templates.update(id, dto);
  }

  /** Удаление: потребители send() деградируют (шаблон пропускается с warn-логом). */
  @Delete(':id')
  async remove(@Param('id', zodPipe({ param: templateIdParamSchema })) id: string) {
    return this.templates.remove(id);
  }
}