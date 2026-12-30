import { beforeEach, describe, expect, it, vi } from 'vitest';

// Статистика заказов ходит в tenant-схему через withTenantTx — в юнит-тесте
// мокаем модуль, чтобы не поднимать БД.
vi.mock('./tenant-data', () => ({
  ordersStats30d: vi.fn(),
}));

import { TenantDirectoryService } from './tenant-directory.service';
import { ordersStats30d } from './tenant-data';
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
    vi.mocked(ordersStats30d).mockImplementation(async (tenantId: string) => ({
      ordersCount30d: tenantId === 't1' ? 120 : tenantId === 't2' ? 30 : 0,
      revenue30d: '0',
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
    vi.mocked(ordersStats30d).mockResolvedValue({ ordersCount30d: 5, revenue30d: '0' });
    const { service, searchDirectoryRows, listActiveDirectoryRows } = makeService();

    const result = await service.directory({ q: 'Кострома' });

    expect(searchDirectoryRows).toHaveBeenCalledWith('Кострома', 20);
    expect(listActiveDirectoryRows).not.toHaveBeenCalled();
    expect(result).toHaveLength(1);
    expect(result[0]?.slug).toBe('costroma-grill');
    expect(result[0]?.address).toContain('Ленина');
  });

  it('сбой статистики одной точки не роняет каталог (count=0)', async () => {
    vi.mocked(ordersStats30d).mockRejectedValue(new Error('schema missing'));
    const { service } = makeService();

    const result = await service.directory({});

    expect(result).toHaveLength(3);
    expect(result.every((r) => r.ordersCount30d === 0 && r.popular === false)).toBe(true);
  });

  it('уважает переданный limit для популярных', async () => {
    vi.mocked(ordersStats30d).mockResolvedValue({ ordersCount30d: 1, revenue30d: '0' });
    const { service } = makeService();

    const result = await service.directory({ popular: true, limit: 2 });

    expect(result).toHaveLength(2);
  });
});
