import { Injectable } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import { db } from '../../database/connection';
import { platformSettings } from '../../database/schema/public/platform-settings';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { recordAudit } from '../../common/interceptors/audit.interceptor';
import { requestContext } from '../../common/context/request-context';
import { DEFAULT_PLAN_PRICES, parsePlanPrices } from './platform-settings-prices';
import { SETTING_VALUE_SCHEMAS } from './dto/platform-settings.dto';

/** Строка настройки в платформенном ответе (B-SA3). */
export interface PlatformSettingRow {
  key: string;
  value: unknown;
  updatedAt: string;
}

/**
 * Глобальные настройки платформы (B-SA3): key-value таблица public.platform_settings.
 * Тип значения типизируется реестром zod по ключу (SETTING_VALUE_SCHEMAS);
 * произвольные ключи к PATCH не принимаются (422). Цены тарифов — потребители
 * changePlan/ensureSubscription через getPlanPrices() (fallback — константа).
 */
@Injectable()
export class PlatformSettingsService {
  /** Список всех настроек, сортировка по key. */
  async list(): Promise<PlatformSettingRow[]> {
    const rows = await db.select().from(platformSettings).orderBy(asc(platformSettings.key));
    return rows.map(toRow);
  }

  async get(key: string): Promise<PlatformSettingRow> {
    const row = await this.findRow(key);
    if (!row) throw new AppError(ErrorCode.NOT_FOUND, `Настройка "${key}" не найдена`);
    return toRow(row);
  }

  /**
   * Upsert настройки: значение валидируется реестром по ключу; неизвестный ключ
   * → 422 (новый тип настройки — через расширение реестра и релиз backend).
   * Аудит: setting.created (новая строка) / setting.updated (before/after).
   */
  async setValue(key: string, value: unknown, actorId: string | null): Promise<PlatformSettingRow> {
    const schema = SETTING_VALUE_SCHEMAS[key];
    if (!schema) throw new AppError(ErrorCode.VALIDATION_ERROR, `Неизвестный ключ настройки: ${key}`);
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Ошибка валидации значения настройки', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }

    const existing = await this.findRow(key);
    await db
      .insert(platformSettings)
      .values({ key, value: parsed.data, updatedAt: new Date(), updatedBy: actorId })
      .onConflictDoUpdate({
        target: platformSettings.key,
        set: { value: parsed.data, updatedAt: new Date(), updatedBy: actorId },
      });
    await this.audit(
      existing ? 'setting.updated' : 'setting.created',
      key,
      existing ? { key, value: existing.value } : null,
      { key, value: parsed.data },
    );
    return this.get(key);
  }

  /**
   * Удаление настройки: допустимо для любого ключа — потребители деградируют
   * к fallback-значениям (цены тарифов → DEFAULT_PLAN_PRICES, валюта → RUB в
   * потребителях). Аудит: setting.deleted (before-значение).
   */
  async remove(key: string): Promise<{ key: string; deleted: true }> {
    const existing = await this.findRow(key);
    if (!existing) throw new AppError(ErrorCode.NOT_FOUND, `Настройка "${key}" не найдена`);
    await db.delete(platformSettings).where(eq(platformSettings.key, key));
    await this.audit('setting.deleted', key, { key, value: existing.value }, null);
    return { key, deleted: true };
  }

  /**
   * Цены тарифов (копейки/месяц) из настройки billing.plans; при отсутствии
   * или повреждении строки — встроенный fallback DEFAULT_PLAN_PRICES.
   */
  async getPlanPrices(): Promise<Record<string, number>> {
    const row = await this.findRow('billing.plans');
    return parsePlanPrices(row?.value) ?? DEFAULT_PLAN_PRICES;
  }

  private async findRow(key: string): Promise<typeof platformSettings.$inferSelect | undefined> {
    const [row] = await db.select().from(platformSettings).where(eq(platformSettings.key, key)).limit(1);
    return row;
  }

  /** Семантический аудит с before/after (паритет TenantsService.audit). */
  private async audit(action: string, key: string, before: unknown, after: unknown): Promise<void> {
    try {
      await recordAudit({
        tenantId: null,
        userId: requestContext.user()?.id ?? null,
        action,
        entityType: 'setting',
        entityId: key,
        before,
        after,
        requestId: requestContext.requestId() ?? null,
      });
    } catch {
      // Аудит не роняет ответ (образец AuditInterceptor).
    }
  }
}

function toRow(row: typeof platformSettings.$inferSelect): PlatformSettingRow {
  return { key: row.key, value: row.value, updatedAt: row.updatedAt.toISOString() };
}