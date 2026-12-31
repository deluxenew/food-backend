/**
 * Доступ к тенантовым данным точки: настройки витрины и живая статистика
 * заказов 30d. Все запросы — только через withTenantTx (search_path = схема
 * тенанта). Файл НЕ импортирует соединение (арх-правило 5, boundaries.spec.ts):
 * публичные таблицы читает TenantsService/TenantsRepository, сюда они не попадают.
 */
import { and, count, eq, gte, ne, sum } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { tenantSettings } from '../../database/schema/tenant/tenant-settings';
import { orders } from '../../database/schema/tenant/orders';
import { kopecksToRubbles } from '../../common/money/money';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { writeOutboxEvent } from '../outbox/outbox.service';

export interface SettingsResponse {
  logoUrl: string | null;
  colors: Record<string, string>;
  /** Контракт часов — массив окон [{day, open, close}]; [] = 24/7. */
  workingHours: unknown[];
  deliveryZone: unknown;
  deliveryBaseFeeKopecks: number;
  deliveryPerKmKopecks: number;
  minOrderKopecks: number;
  currency: string;
  timezone: string;
  acceptsOrders: boolean;
  /** Фаза 5: квота хранилища тенанта (байты) — только чтение (PATCH не принимает). */
  maxStorageBytes: number;
}

/** Статистика заказов точки за последние 30 дней (исключая отменённые). */
export interface TenantStats30d {
  ordersCount30d: number;
  /** Сумма рублей в строковом виде ("750.00") — контракт денег. */
  revenue30d: string;
}

/**
 * Живая агрегация заказов за последние 30 дней (без CANCELLED) по tenant-схеме.
 * Считается по orders, а не из ночных агрегатов order_stats_daily — данные
 * актуальны всегда, включая заказы текущего дня.
 */
export async function ordersStats30d(tenantId: string): Promise<TenantStats30d> {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const [agg] = await withTenantTx(tenantId, async (tx) =>
    tx
      .select({ orderCount: count(), revenueKopecks: sum(orders.totalKopecks) })
      .from(orders)
      .where(and(eq(orders.tenantId, tenantId), gte(orders.createdAt, since), ne(orders.status, 'CANCELLED'))),
  );
  return {
    ordersCount30d: agg?.orderCount ?? 0,
    revenue30d: kopecksToRubbles(Number(agg?.revenueKopecks ?? 0)),
  };
}

/**
 * Обогащение публичного каталога одной точки: счётчик заказов 30d и логотип.
 * Один withTenantTx на точку (вместо двух отдельных), чтобы каталог не делал
 * лишних переключений search_path.
 */
export async function getDirectoryMetrics(
  tenantId: string,
): Promise<{ ordersCount30d: number; logoUrl: string | null }> {
  return withTenantTx(tenantId, async (tx) => {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [agg] = await tx
      .select({ orderCount: count() })
      .from(orders)
      .where(
        and(
          eq(orders.tenantId, tenantId),
          gte(orders.createdAt, since),
          ne(orders.status, 'CANCELLED'),
        ),
      );
    const [settings] = await tx
      .select({ logoUrl: tenantSettings.logoUrl })
      .from(tenantSettings)
      .where(eq(tenantSettings.tenantId, tenantId))
      .limit(1);
    return {
      ordersCount30d: agg?.orderCount ?? 0,
      logoUrl: settings?.logoUrl ?? null,
    };
  });
}

export async function getTenantSettings(tenantId: string): Promise<SettingsResponse> {
  return withTenantTx(tenantId, async (tx) => {
    const rows = await tx.select().from(tenantSettings).where(eq(tenantSettings.tenantId, tenantId)).limit(1);
    const settings = rows[0];
    if (!settings) {
      throw new AppError(ErrorCode.NOT_FOUND, 'Настройки тенанта не найдены');
    }
    return toSettingsResponse(settings);
  });
}

export async function updateTenantSettings(tenantId: string, patch: Partial<SettingsResponse>): Promise<SettingsResponse> {
  return withTenantTx(tenantId, async (tx) => {
    const rows = await tx
      .update(tenantSettings)
      .set({
        logoUrl: patch.logoUrl,
        colors: patch.colors,
        workingHours: patch.workingHours,
        deliveryZone: patch.deliveryZone as never,
        deliveryBaseFeeKopecks: patch.deliveryBaseFeeKopecks,
        deliveryPerKmKopecks: patch.deliveryPerKmKopecks,
        minOrderKopecks: patch.minOrderKopecks,
        acceptsOrders: patch.acceptsOrders,
        updatedAt: new Date(),
      })
      .where(eq(tenantSettings.tenantId, tenantId))
      .returning();
    const settings = rows[0];
    if (!settings) throw new AppError(ErrorCode.NOT_FOUND, 'Настройки тенанта не найдены');
    await writeOutboxEvent(tx, {
      eventType: 'tenant.settings_updated',
      aggregateType: 'tenant',
      aggregateId: tenantId,
      tenantId,
      payload: { v: 1, tenantId },
    });
    return toSettingsResponse(settings);
  });
}

function toSettingsResponse(settings: typeof tenantSettings.$inferSelect): SettingsResponse {
  return {
    logoUrl: settings.logoUrl,
    colors: (settings.colors ?? {}) as Record<string, string>,
    workingHours: (settings.workingHours ?? []) as unknown[],
    deliveryZone: settings.deliveryZone,
    deliveryBaseFeeKopecks: settings.deliveryBaseFeeKopecks,
    deliveryPerKmKopecks: settings.deliveryPerKmKopecks,
    minOrderKopecks: settings.minOrderKopecks,
    currency: settings.currency,
    timezone: settings.timezone,
    acceptsOrders: settings.acceptsOrders,
    maxStorageBytes: settings.maxStorageBytes,
  };
}