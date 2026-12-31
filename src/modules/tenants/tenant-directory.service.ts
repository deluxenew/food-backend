import { Injectable } from '@nestjs/common';
import {
  TenantsRepository,
  type TenantDirectoryRow,
} from './tenants.repository';
import { getDirectoryMetrics } from './tenant-data';
import { DIRECTORY_MAX_LIMIT } from './dto/tenants.dto';

/** Параметры каталога (структурно совместимы с провалидированным query-DTO). */
export interface DirectoryQuery {
  q?: string;
  popular?: boolean;
  limit?: number;
  offset?: number;
}

/** Элемент публичного каталога для гостевого выбора точки. */
export interface DirectoryTenantDto {
  id: string;
  slug: string;
  name: string;
  address: string | null;
  /** Заказы за 30 дней (без CANCELLED) — сигнал популярности. */
  ordersCount30d: number;
  /** Есть заказы за 30 дней. */
  popular: boolean;
  /** Логотип точки из tenant_settings (может отсутствовать). */
  logoUrl: string | null;
}

const POPULAR_LIMIT = 6;
const SEARCH_LIMIT = 20;
const BROWSE_LIMIT = 20;

/**
 * TTL кэша статистики заказов на точку. Каталог — публичный и может
 * запрашиваться часто; без кэша каждый запрос делал бы N тяжёлых
 * агрегаций по tenant-схемам. Данные о заказах не обязаны быть секундными,
 * поэтому окно в 60 секунд снижает нагрузку, не пряча популярность надолго.
 */
const STATS_TTL_MS = 60_000;

interface CachedStats {
  at: number;
  count: number;
  logoUrl: string | null;
}

/**
 * Публичный каталог точек для гостя: поиск по названию/слагу/адресу и
 * секция «Популярные» (ранг по реальным заказам 30d). Данные каждой точки
 * читаются через tenant-data (withTenantTx); сбой статистики одной точки
 * не роняет весь каталог.
 */
@Injectable()
export class TenantDirectoryService {
  private readonly statsCache = new Map<string, CachedStats>();

  constructor(private readonly tenants: TenantsRepository) {}

  async directory(query: DirectoryQuery): Promise<DirectoryTenantDto[]> {
    const q = query.q?.trim();
    const offset = Number.isInteger(query.offset) ? (query.offset as number) : 0;
    const requestedLimit =
      query.limit ?? (query.popular ? POPULAR_LIMIT : q ? SEARCH_LIMIT : BROWSE_LIMIT);
    // Жёсткий верхний предел даже при обходе zod (вызов сервиса из кода).
    const limit = Math.min(Math.max(1, requestedLimit), DIRECTORY_MAX_LIMIT);

    const rows: TenantDirectoryRow[] = q
      ? await this.tenants.searchDirectoryRows(q, limit, offset)
      : await this.tenants.listActiveDirectoryRows();

    const withStats = await Promise.all(rows.map((row) => this.withStats(row)));

    if (q) {
      // Поиск: порядок и страница уже применены в SQL (имя); поля — whitelist.
      return withStats.map((row) => this.toDto(row));
    }

    // Каталог/популярные: больше заказов → выше; при равенстве — по имени.
    withStats.sort(
      (a, b) =>
        b.ordersCount30d - a.ordersCount30d || a.name.localeCompare(b.name, 'ru'),
    );

    // Секция «Популярные» — только реально востребованные точки (заказы 30d).
    const ranked =
      query.popular === true
        ? withStats.filter((row) => row.ordersCount30d > 0)
        : withStats;

    // Пагинация для неквалифицированной выборки (все активные точки).
    return ranked.slice(offset, offset + limit).map((row) => this.toDto(row));
  }

  /** Явный белый список полей: наружу не уходят settings/контакты/подписки. */
  private toDto(row: DirectoryTenantDto): DirectoryTenantDto {
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      address: row.address,
      ordersCount30d: row.ordersCount30d,
      popular: row.ordersCount30d > 0,
      logoUrl: row.logoUrl,
    };
  }

  private async withStats(row: TenantDirectoryRow): Promise<DirectoryTenantDto> {
    const metrics = await this.metricsCached(row.id);
    return {
      ...row,
      ordersCount30d: metrics.ordersCount30d,
      logoUrl: metrics.logoUrl,
      popular: false,
    };
  }

  private async metricsCached(
    tenantId: string,
  ): Promise<{ ordersCount30d: number; logoUrl: string | null }> {
    const now = Date.now();
    const cached = this.statsCache.get(tenantId);
    if (cached && now - cached.at < STATS_TTL_MS) {
      return { ordersCount30d: cached.count, logoUrl: cached.logoUrl };
    }
    let ordersCount30d = 0;
    let logoUrl: string | null = null;
    try {
      const metrics = await getDirectoryMetrics(tenantId);
      ordersCount30d = metrics.ordersCount30d;
      logoUrl = metrics.logoUrl;
    } catch {
      // Тенант-схема недоступна/ещё не готова — каталог обязан отвечать.
      ordersCount30d = 0;
      logoUrl = null;
    }
    this.statsCache.set(tenantId, { at: now, count: ordersCount30d, logoUrl });
    return { ordersCount30d, logoUrl };
  }
}
