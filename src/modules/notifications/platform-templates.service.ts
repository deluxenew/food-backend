import { Injectable } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import { db } from '../../database/connection';
import { notificationTemplates } from '../../database/schema/public/notification-templates';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { recordAudit } from '../../common/interceptors/audit.interceptor';
import { requestContext } from '../../common/context/request-context';
import type { TemplateCreateDto, TemplateUpdateDto } from './dto/platform-templates.dto';

/** Строка шаблона в платформенном ответе (B-SA4′): даты — ISO-строки. */
export interface NotificationTemplateRow {
  id: string;
  slug: string;
  titleTemplate: string;
  bodyTemplate: string;
  channels: string[];
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * Платформенный CRUD шаблонов уведомлений (B-SA4′): публичная таблица
 * public.notification_templates (глобальна, tenantId нет). Потребитель —
 * NotificationsService.send: ищет шаблон по slug с isActive=true; удалённый
 * или деактивированный шаблон пропускается с warn-логом (деградация).
 * Аудит: template.created/updated/deleted (entityType `template`).
 */
@Injectable()
export class PlatformTemplatesService {
  /** Список всех шаблонов: детерминированная сортировка по slug (паритет settings). */
  async list(): Promise<NotificationTemplateRow[]> {
    const rows = await db.select().from(notificationTemplates).orderBy(asc(notificationTemplates.slug));
    return rows.map(toRow);
  }

  async get(id: string): Promise<NotificationTemplateRow> {
    const template = await this.find(id);
    if (!template) throw new AppError(ErrorCode.NOT_FOUND, 'Шаблон уведомления не найден');
    return toRow(template);
  }

  /** Создание: slug уникален (pre-check → 409; UNIQUE-конstraint — страховка гонки). */
  async create(dto: TemplateCreateDto): Promise<NotificationTemplateRow> {
    await this.assertSlugFree(dto.slug);
    const [row] = await db
      .insert(notificationTemplates)
      .values({ ...dto, isActive: dto.isActive ?? true })
      .returning();
    await this.audit('template.created', row!.id, row!.slug, { after: toRow(row!) });
    return toRow(row!);
  }

  /**
   * Частичное обновление; смена slug — с проверкой занятости (409).
   * updatedAt проставляется сервисом явно: триггера на таблице нет.
   */
  async update(id: string, dto: TemplateUpdateDto): Promise<NotificationTemplateRow> {
    const before = await this.find(id);
    if (!before) throw new AppError(ErrorCode.NOT_FOUND, 'Шаблон уведомления не найден');
    if (dto.slug && dto.slug !== before.slug) await this.assertSlugFree(dto.slug);
    const [row] = await db
      .update(notificationTemplates)
      .set({
        ...(dto.slug !== undefined ? { slug: dto.slug } : {}),
        ...(dto.titleTemplate !== undefined ? { titleTemplate: dto.titleTemplate } : {}),
        ...(dto.bodyTemplate !== undefined ? { bodyTemplate: dto.bodyTemplate } : {}),
        ...(dto.channels !== undefined ? { channels: dto.channels } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        updatedAt: new Date(),
      })
      .where(eq(notificationTemplates.id, id))
      .returning();
    await this.audit('template.updated', id, before.slug, { before: toRow(before), after: toRow(row!) });
    return toRow(row!);
  }

  /**
   * Жёсткое удаление. Потребители деградируют: send() пропускает удалённый
   * slug с warn-логом (паритет deletion настроек — без fallback-механики).
   * Аудит: template.deleted (before).
   */
  async remove(id: string): Promise<{ id: string; deleted: true }> {
    const before = await this.find(id);
    if (!before) throw new AppError(ErrorCode.NOT_FOUND, 'Шаблон уведомления не найден');
    await db.delete(notificationTemplates).where(eq(notificationTemplates.id, id));
    await this.audit('template.deleted', id, before.slug, { before: toRow(before) });
    return { id, deleted: true };
  }

  private async find(id: string): Promise<typeof notificationTemplates.$inferSelect | undefined> {
    const [row] = await db.select().from(notificationTemplates).where(eq(notificationTemplates.id, id)).limit(1);
    return row;
  }

  private async assertSlugFree(slug: string): Promise<void> {
    const [existing] = await db
      .select({ id: notificationTemplates.id })
      .from(notificationTemplates)
      .where(eq(notificationTemplates.slug, slug))
      .limit(1);
    if (existing) throw new AppError(ErrorCode.CONFLICT, 'Шаблон с таким slug уже существует', { field: 'slug' });
  }

  /** Семантический аудит с before/after (паритет AdsService.audit / settings). */
  private async audit(action: string, entityId: string, slug: string, changes: { before?: unknown; after?: unknown }): Promise<void> {
    try {
      await recordAudit({
        tenantId: null, // шаблоны глобальны
        userId: requestContext.user()?.id ?? null,
        action,
        entityType: 'template',
        entityId,
        before: changes.before ?? null,
        after: changes.after ?? null,
        requestId: requestContext.requestId() ?? null,
      });
    } catch {
      // Аудит не роняет ответ (образец AuditInterceptor).
    }
  }
}

function toRow(template: typeof notificationTemplates.$inferSelect): NotificationTemplateRow {
  return {
    id: template.id,
    slug: template.slug,
    titleTemplate: template.titleTemplate,
    bodyTemplate: template.bodyTemplate,
    channels: template.channels,
    isActive: template.isActive,
    createdAt: template.createdAt.toISOString(),
    updatedAt: template.updatedAt.toISOString(),
  };
}