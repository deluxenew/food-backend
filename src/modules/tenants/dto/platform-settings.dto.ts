import { z } from 'zod';

/**
 * Ключ настройки: латиница/цифры/точка/дефис/подчёркивание, 1–64 символов
 * (паритет platform_settings.key и audit_logs.entity_id — varchar(64)).
 */
export const settingKeySchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i, 'Ключ настройки: латиница, цифры, точка, дефис, подчёркивание (1–64)');

/**
 * Тело PATCH настройки: { value }. Тип значения проверяет реестр по ключу
 * (PlatformSettingsService.setValue) — ZodValidationPipe не знает :key.
 */
export const settingValueBodySchema = z.object({ value: z.unknown() });

/**
 * Реестр значений настроек: ключ → zod-схема значения. Новый тип настройки =
 * запись здесь (релиз backend); произвольные ключи к PATCH не принимаются.
 */
export const SETTING_VALUE_SCHEMAS: Record<string, z.ZodType> = {
  /** Валюта биллинга: ISO-4217, три заглавные буквы. */
  'billing.currency': z.string().regex(/^[A-Z]{3}$/, 'Валюта: три заглавные буквы ISO-4217 (например RUB)'),
  /** Цены тарифов (копейки/месяц): полный map всех четырёх тарифов; лишние ключи отклоняются. */
  'billing.plans': z
    .object({
      FREE: z.number().int().min(0),
      BASIC: z.number().int().min(0),
      BUSINESS: z.number().int().min(0),
      PREMIUM: z.number().int().min(0),
    })
    .strict(),
  /** Фича-флаги платформы: имя → boolean. */
  'feature_flags': z.record(z.string(), z.boolean()),
};

export type SettingValueBodyDto = z.infer<typeof settingValueBodySchema>;