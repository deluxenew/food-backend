import { Injectable } from '@nestjs/common';
import {
  TenantsRepository,
  type TenantDirectoryRow,
} from './tenants.repository';
import { ordersStats30d } from './tenant-data';

/** Параметры каталога (структурно совместимы с провалидированным query-DTO). */
export interface DirectoryQuery {
  q?: string;
  popular?: boolean;
  limit?: number;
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
}

const POPULAR_LIMIT = 6;
const SEARCH_LIMIT = 20;
const DIRECTORY_LIMIT = 50;

/**
 * Публичный каталог точек для гостя: поиск по названию/слагу/адресу и
 * секция «Популярные» (ранг по реальным заказам 30d). Данные каждой точки
 * читаются через tenant-data (withTenantTx); сбой статистики одной точки
 * не роняет весь каталог.
 */
@Injectable()
export class TenantDirectoryService {
  constructor(private readonly tenants: TenantsRepository) {}

  async directory(query: DirectoryQuery): Promise<DirectoryTenantDto[]> {
    const q = query.q?.trim();
    const limit =
      query.limit ?? (query.popular ? POPULAR_LIMIT : q ? SEARCH_LIMIT : DIRECTORY_LIMIT);

    const rows: TenantDirectoryRow[] = q
      ? await this.tenants.searchDirectoryRows(q, limit)
      : await this.tenants.listActiveDirectoryRows();

    const withStats = await Promise.all(rows.map((row) => this.withStats(row)));

    if (q) {
      // Поиск: сохраняем порядок репозитория (имя), популярность — только флаг.
      return withStats.map((row) => ({ ...row, popular: row.ordersCount30d > 0 }));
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

    return ranked
      .slice(0, limit)
      .map((row) => ({ ...row, popular: row.ordersCount30d > 0 }));
  }

  private async withStats(row: TenantDirectoryRow): Promise<DirectoryTenantDto> {
    let ordersCount30d = 0;
    try {
      ordersCount30d = (await ordersStats30d(row.id)).ordersCount30d;
    } catch {
      // Тенант-схема недоступна/ещё не готова — каталог обязан отвечать.
      ordersCount30d = 0;
    }
    return { ...row, ordersCount30d, popular: false };
  }
}
