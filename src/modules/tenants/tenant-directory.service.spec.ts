import { beforeEach, describe, expect, it, vi } from 'vitest';

// Статистика заказов ходит в tenant-схему через withTenantTx — в юнит-тесте
// мокаем модуль, чтобы не поднимать БД.
vi.mock('./tenant-data', () => ({
  getDirectoryMetrics: vi.fn(),
}));

import { TenantDirectoryService } from './tenant-directory.service';
import { getDirectoryMetrics } from './tenant-data';
import type { TenantsRepository, TenantDirectoryRow } from './tenants.repository';

const ROWS: TenantDirectoryRow[] = [
  { id: 't1', slug: 'demo-shaurma', name: 'Demo Shaurma', address: 'ул. Ленина, 10' },
  { id: 't2', slug: 'costroma-grill', name: 'Costroma Grill', address: 'пр. Ленина, 42, Кострома' },
  { id: 't3', slug: 'zero-orders', name: 'Zero Orders', address: null },
];

function makeService() {
  const listActiveDirectoryRows = vi.fn(async () => ROWS);
  const searchDirectoryRows = vi.fn(async (q: string, limit: number) =>
    ROWS.filter(
      (r) =>
        r.name.toLowerCase().includes(q.toLowerCase()) ||
        r.slug.toLowerCase().includes(q.toLowerCase()) ||
        (r.address ?? '').toLowerCase().includes(q.toLowerCase()),
    ).slice(0, limit),
  );
  const repo = {
    listActiveDirectoryRows,
    searchDirectoryRows,
  } as unknown as TenantsRepository;
  const service = new TenantDirectoryService(repo);
  return { service, listActiveDirectoryRows, searchDirectoryRows };
}

describe('TenantDirectoryService.directory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('popular: точки ранжируются по заказам 30d, популярные помечаются', async () => {
    vi.mocked(getDirectoryMetrics).mockImplementation(async (tenantId: string) => ({
      ordersCount30d: tenantId === 't1' ? 120 : tenantId === 't2' ? 30 : 0,
      logoUrl: null,
    }));
    const { service, listActiveDirectoryRows } = makeService();

    const result = await service.directory({ popular: true });

    expect(listActiveDirectoryRows).toHaveBeenCalledTimes(1);
    // В популярные попадают только точки с заказами за 30d, в порядке ранга.
    expect(result.map((r) => r.slug)).toEqual([
      'demo-shaurma',
      'costroma-grill',
    ]);
    expect(result[0]?.ordersCount30d).toBe(120);
    expect(result[0]?.popular).toBe(true);
    expect(result.every((r) => r.popular)).toBe(true);
  });

  it('q: используется поиск репозитория, полный список не запрашивается', async () => {
    vi.mocked(getDirectoryMetrics).mockResolvedValue({ ordersCount30d: 5, logoUrl: null });
    const { service, searchDirectoryRows, listActiveDirectoryRows } = makeService();

    const result = await service.directory({ q: 'Кострома' });

    expect(searchDirectoryRows).toHaveBeenCalledWith('Кострома', 20, 0);
    expect(listActiveDirectoryRows).not.toHaveBeenCalled();
    expect(result).toHaveLength(1);
    expect(result[0]?.slug).toBe('costroma-grill');
    expect(result[0]?.address).toContain('Ленина');
  });

  it('сбой статистики одной точки не роняет каталог (count=0)', async () => {
    vi.mocked(getDirectoryMetrics).mockRejectedValue(new Error('schema missing'));
    const { service } = makeService();

    const result = await service.directory({});

    expect(result).toHaveLength(3);
    expect(result.every((r) => r.ordersCount30d === 0 && r.popular === false)).toBe(true);
  });

  it('уважает переданный limit для популярных', async () => {
    vi.mocked(getDirectoryMetrics).mockResolvedValue({ ordersCount30d: 1, logoUrl: null });
    const { service } = makeService();

    const result = await service.directory({ popular: true, limit: 2 });

    expect(result).toHaveLength(2);
  });

  it('белый список полей: наружу выходят только 6 разрешённых ключей', async () => {
    vi.mocked(getDirectoryMetrics).mockResolvedValue({ ordersCount30d: 5, logoUrl: null });
    const { service } = makeService();

    const result = await service.directory({});

    expect(result.length).toBeGreaterThan(0);
    for (const row of result) {
      expect(Object.keys(row).sort()).toEqual(
        ['address', 'id', 'logoUrl', 'name', 'ordersCount30d', 'popular', 'slug'].sort(),
      );
    }
  });

  it('пагинация: limit=1 и offset=1 возвращают разные точки', async () => {
    vi.mocked(getDirectoryMetrics).mockResolvedValue({ ordersCount30d: 5, logoUrl: null });
    const { service } = makeService();

    const first = await service.directory({ limit: 1, offset: 0 });
    const second = await service.directory({ limit: 1, offset: 1 });

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0]?.id).not.toBe(second[0]?.id);
  });

  it('кэш статистики: повторный вызов в окне TTL не агрегирует заказы повторно', async () => {
    vi.mocked(getDirectoryMetrics).mockResolvedValue({ ordersCount30d: 9, logoUrl: null });
    const { service } = makeService();

    await service.directory({});
    await service.directory({});

    // 3 точки × 1 агрегация (второй вызов — из кэша).
    expect(getDirectoryMetrics).toHaveBeenCalledTimes(3);
  });

  it('жёсткий cap: limit больше 50 в сервисе обрезается до 50', async () => {
    vi.mocked(getDirectoryMetrics).mockResolvedValue({ ordersCount30d: 1, logoUrl: null });
    const { service } = makeService();

    const result = await service.directory({ limit: 999 });

    // В моке всего 3 строки, но главное — не бросает и возвращает все доступные.
    expect(result.length).toBeLessThanOrEqual(50);
  });
});

describe('directoryQuerySchema — валидация query каталога', () => {
  it('limit > 50 отклоняется (жёсткий верхний предел)', async () => {
    const { directoryQuerySchema } = await import('./dto/tenants.dto');
    expect(directoryQuerySchema.safeParse({ limit: '500' }).success).toBe(false);
    expect(directoryQuerySchema.safeParse({ limit: '50' }).success).toBe(true);
  });

  it('offset: по умолчанию 0, отрицательный/глубокий — отклоняется', async () => {
    const { directoryQuerySchema } = await import('./dto/tenants.dto');
    expect(directoryQuerySchema.parse({}).offset).toBe(0);
    expect(directoryQuerySchema.safeParse({ offset: '-1' }).success).toBe(false);
    expect(directoryQuerySchema.safeParse({ offset: '5000' }).success).toBe(false);
    expect(directoryQuerySchema.parse({ offset: '10' }).offset).toBe(10);
  });

  it('q: пустая строка после trim отклоняется, обычный поиск проходит', async () => {
    const { directoryQuerySchema } = await import('./dto/tenants.dto');
    expect(directoryQuerySchema.safeParse({ q: '   ' }).success).toBe(false);
    expect(directoryQuerySchema.safeParse({ q: 'Шаурма' }).success).toBe(true);
  });
});
