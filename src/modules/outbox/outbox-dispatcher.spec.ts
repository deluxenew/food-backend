/**
 * Юнит-тесты outbox-диспетчера (P1, T08): маршрутизация, break-on-error,
 * dead-letter (attempts/last_error/status), advisory-lock, маркировка
 * dispatched, fan-out очереди, глобальные события.
 * Все внешние зависимости замоканы (db/redis/queue) — инфраструктура не нужна.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OutboxDispatcher } from './outbox-dispatcher';
import type { ClientGateway } from '../realtime/client.gateway';
import type { StaffGateway } from '../realtime/staff.gateway';
import type { PlatformGateway } from '../realtime/platform.gateway';
import { outboxEvents } from '../../database/schema/public/outbox-events';
import { kopecksToRubbles } from '../../common/money/money';

type OutboxRow = typeof outboxEvents.$inferSelect;

const TENANT_ID = '11111111-1111-4111-8111-111111111111';

const mocks = vi.hoisted(() => ({
  tx: { execute: vi.fn(), select: vi.fn(), update: vi.fn() },
  db: { transaction: vi.fn() },
  enqueueNotification: vi.fn(),
  enqueueFileCleanup: vi.fn(),
}));

vi.mock('../../database/connection', () => ({ db: mocks.db, pool: {}, closeDatabase: vi.fn() }));
vi.mock('../../database/redis', () => ({ redis: {}, redisSubscriber: {}, closeRedis: vi.fn() }));
vi.mock('../../jobs/notification-job', () => ({ enqueueNotification: mocks.enqueueNotification }));
vi.mock('../../jobs/file-cleanup-job', () => ({ enqueueFileCleanup: mocks.enqueueFileCleanup }));
// T08: порог попыток из env (OUTBOX_MAX_ATTEMPTS, дефолт 10) — герметичный мок.
vi.mock('../../config/configuration', () => ({
  configuration: () => ({ OUTBOX_MAX_ATTEMPTS: 10 }),
}));

/** Стенд-строка outbox (полный набор полей схемы). */
function makeRow(id: number, overrides: Partial<OutboxRow> = {}): OutboxRow {
  return {
    id,
    tenantId: TENANT_ID,
    eventType: 'order.created',
    aggregateType: 'order',
    aggregateId: `o${id}`,
    payload: { orderId: `o${id}` },
    sequence: id,
    dispatchedAt: null,
    // T08: dead-letter поля (дефолты схемы).
    attempts: 0,
    lastError: null,
    status: 'pending',
    createdAt: new Date(),
    ...overrides,
  };
}

/** Цепочка tx.select().from().where().orderBy().limit() → rows. */
function selectRows(rows: OutboxRow[]): void {
  mocks.tx.select.mockReturnValue({
    from: () => ({
      where: () => ({
        orderBy: () => ({
          limit: () => Promise.resolve(rows),
        }),
      }),
    }),
  });
}

/** Собранные значения tx.update(...).set({...}) — для проверки dispatched-маркировки. */
let dispatchedUpdates: Array<Record<string, unknown>> = [];

function makeGateways(): {
  client: { emitToOrder: ReturnType<typeof vi.fn> };
  staff: { emitToTenant: ReturnType<typeof vi.fn> };
  platform: { emitToPlatform: ReturnType<typeof vi.fn> };
} {
  return {
    client: { emitToOrder: vi.fn() },
    staff: { emitToTenant: vi.fn() },
    platform: { emitToPlatform: vi.fn() },
  };
}

/** Telegram-стаб для тестов маршрутизации квота-события (структурный тип). */
interface TelegramStub {
  handleOrderEvent: ReturnType<typeof vi.fn>;
  notifyStorageQuotaWarning: ReturnType<typeof vi.fn>;
}

function buildDispatcher(gateways: ReturnType<typeof makeGateways>, telegram?: TelegramStub): OutboxDispatcher {
  return new OutboxDispatcher(
    gateways.client as unknown as ClientGateway,
    gateways.staff as unknown as StaffGateway,
    gateways.platform as unknown as PlatformGateway,
    telegram as unknown as ConstructorParameters<typeof OutboxDispatcher>[3],
  );
}

/** Вызов приватного drain() (в продакшене его запускает таймер onModuleInit). */
async function drain(dispatcher: OutboxDispatcher): Promise<void> {
  await (dispatcher as unknown as { drain(): Promise<void> }).drain();
}

describe('outbox-dispatcher (юнит)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dispatchedUpdates = [];
    mocks.db.transaction.mockImplementation(async (cb: (tx: typeof mocks.tx) => Promise<unknown>) => cb(mocks.tx));
    mocks.tx.execute.mockResolvedValue({ rows: [{ locked: true }] });
    mocks.tx.update.mockImplementation(() => ({
      set: (values: Record<string, unknown>) => {
        dispatchedUpdates.push(values);
        return { where: () => Promise.resolve() };
      },
    }));
    selectRows([]);
  });

  it('happy path: тенантовое событие → /staff + проекция /client + dispatched + уведомление', async () => {
    const row = makeRow(1, {
      payload: { orderId: 'o1', orderNumber: 5, orderType: 'TAKEAWAY', totalKopecks: 33000, customerId: 'c1' },
    });
    selectRows([row]);
    const gateways = makeGateways();

    await drain(buildDispatcher(gateways));

    // /staff — полный payload + sequence (курсор resync).
    expect(gateways.staff.emitToTenant).toHaveBeenCalledWith(TENANT_ID, 'order:created', {
      orderId: 'o1',
      orderNumber: 5,
      orderType: 'TAKEAWAY',
      totalKopecks: 33000,
      customerId: 'c1',
      sequence: 1,
    });
    // /client — whitelist-проекция order.created (деньги строкой рублей) + sequence.
    expect(gateways.client.emitToOrder).toHaveBeenCalledWith('o1', 'order:created', {
      orderId: 'o1',
      orderNumber: 5,
      orderType: 'TAKEAWAY',
      status: 'CREATED',
      total: kopecksToRubbles(33000),
      sequence: 1,
    });
    // Маркировка dispatched после успешной обработки.
    expect(dispatchedUpdates).toHaveLength(1);
    expect(dispatchedUpdates[0]?.dispatchedAt).toBeInstanceOf(Date);
    // Уведомление с jobId evt-{id} (дедупликация BullMQ).
    expect(mocks.enqueueNotification).toHaveBeenCalledWith(
      expect.objectContaining({ templateSlug: 'order_created', tenantId: TENANT_ID, customerId: 'c1' }),
      'evt-1',
    );
  });

  it('break-on-error: событие упало — остаток пачки не обработан и не помечен dispatched', async () => {
    selectRows([makeRow(1, { payload: { orderId: 'o1' } }), makeRow(2, { payload: { orderId: 'o2' } })]);
    const gateways = makeGateways();
    gateways.client.emitToOrder.mockImplementationOnce(() => {
      throw new Error('boom');
    });

    await drain(buildDispatcher(gateways));

    // Первый заказ обработан (эмитт попытка была), второй — нет (break).
    expect(gateways.client.emitToOrder).toHaveBeenCalledTimes(1);
    // Маркировки dispatched нет; handle упал до enqueue — уведомления нет.
    expect(mocks.enqueueNotification).not.toHaveBeenCalled();
    // T08: вместо dispatched — учёт попытки (attempts=1, last_error), НЕ dead.
    expect(dispatchedUpdates).toHaveLength(1);
    expect(dispatchedUpdates[0]?.attempts).toBe(1);
    expect(dispatchedUpdates[0]?.lastError).toBe('boom');
    expect(dispatchedUpdates[0]?.dispatchedAt).toBeUndefined();
    expect(dispatchedUpdates[0]?.status).toBeUndefined();
  });

  it('T08: попытки исчерпаны (attempts = MAX−1) → status=dead, пачка продолжается', async () => {
    selectRows([
      makeRow(1, { attempts: 9, payload: { orderId: 'o1' } }),
      makeRow(2, { payload: { orderId: 'o2' } }),
    ]);
    const gateways = makeGateways();
    gateways.client.emitToOrder.mockImplementationOnce(() => {
      throw new Error('poison');
    });

    await drain(buildDispatcher(gateways));

    // Ядовитое событие помечено dead (attempts=10 = OUTBOX_MAX_ATTEMPTS).
    expect(dispatchedUpdates[0]?.attempts).toBe(10);
    expect(dispatchedUpdates[0]?.status).toBe('dead');
    expect(dispatchedUpdates[0]?.lastError).toBe('poison');
    // Цикл продолжился: следующее событие обработано и помечено dispatched.
    expect(gateways.client.emitToOrder).toHaveBeenCalledTimes(2);
    expect(dispatchedUpdates).toHaveLength(2);
    expect(dispatchedUpdates[1]?.dispatchedAt).toBeInstanceOf(Date);
  });

  it('T08: транзиентная ошибка при attempts < MAX → ретрай (attempts+1), не dead, break', async () => {
    selectRows([makeRow(1, { attempts: 2, payload: { orderId: 'o1' } })]);
    const gateways = makeGateways();
    gateways.client.emitToOrder.mockImplementationOnce(() => {
      throw new Error('transient');
    });

    await drain(buildDispatcher(gateways));

    // attempts 2 → 3 (< 10): status не dead, событие повторится на следующем драйне.
    expect(dispatchedUpdates).toHaveLength(1);
    expect(dispatchedUpdates[0]?.attempts).toBe(3);
    expect(dispatchedUpdates[0]?.lastError).toBe('transient');
    expect(dispatchedUpdates[0]?.status).toBeUndefined();
    expect(dispatchedUpdates[0]?.dispatchedAt).toBeUndefined();
  });

  it('advisory-lock занят конкурентом — драйн пропускается, события не тронуты', async () => {
    mocks.tx.execute.mockResolvedValue({ rows: [{ locked: false }] });
    selectRows([makeRow(1)]);
    const gateways = makeGateways();

    await drain(buildDispatcher(gateways));

    expect(mocks.tx.select).not.toHaveBeenCalled();
    expect(gateways.staff.emitToTenant).not.toHaveBeenCalled();
    expect(dispatchedUpdates).toHaveLength(0);
  });

  it('queue.updated → fan-out order:queue_position по positions[] (не зависит от orderId строки)', async () => {
    const queuePayload = {
      v: 1,
      tenantId: TENANT_ID,
      positions: [
        { orderId: 'o1', position: 1, eta: 10 },
        { orderId: 'o2', position: 2, eta: 15 },
      ],
    };
    const row = makeRow(7, {
      eventType: 'queue.updated',
      aggregateType: 'queue',
      aggregateId: TENANT_ID,
      payload: queuePayload,
    });
    selectRows([row]);
    const gateways = makeGateways();

    await drain(buildDispatcher(gateways));

    expect(gateways.client.emitToOrder).toHaveBeenCalledWith('o1', 'order:queue_position', { orderId: 'o1', position: 1, eta: 10, sequence: 7 });
    expect(gateways.client.emitToOrder).toHaveBeenCalledWith('o2', 'order:queue_position', { orderId: 'o2', position: 2, eta: 15, sequence: 7 });
    expect(gateways.staff.emitToTenant).toHaveBeenCalledWith(TENANT_ID, 'queue:updated', { ...queuePayload, sequence: 7 });
  });

  it('глобальное событие (tenantId null) → только /platform, без уведомления', async () => {
    const row = makeRow(3, {
      tenantId: null,
      eventType: 'tenant.created',
      aggregateType: 'tenant',
      aggregateId: 't1',
      payload: { slug: 'demo-shaurma' },
    });
    selectRows([row]);
    const gateways = makeGateways();

    await drain(buildDispatcher(gateways));

    expect(gateways.platform.emitToPlatform).toHaveBeenCalledWith('tenant:created', { slug: 'demo-shaurma', sequence: 3 });
    expect(gateways.staff.emitToTenant).not.toHaveBeenCalled();
    expect(gateways.client.emitToOrder).not.toHaveBeenCalled();
    expect(mocks.enqueueNotification).not.toHaveBeenCalled();
  });

  it('file.deleted → enqueueFileCleanup {key, tenantId} с jobId evt-{id} + dispatched', async () => {
    const row = makeRow(9, {
      eventType: 'file.deleted',
      aggregateType: 'file',
      aggregateId: 'f-9',
      payload: { key: 'tenant-t-1/menu/a.png', tenantId: TENANT_ID },
    });
    selectRows([row]);
    const gateways = makeGateways();

    await drain(buildDispatcher(gateways));

    // Задача физического удаления в очередь file-cleanup (дедупликация evt-{id}).
    expect(mocks.enqueueFileCleanup).toHaveBeenCalledWith(
      { key: 'tenant-t-1/menu/a.png', tenantId: TENANT_ID },
      'evt-9',
    );
    expect(mocks.enqueueNotification).not.toHaveBeenCalled();
    // Событие маркируется dispatched после успешной постановки задачи.
    expect(dispatchedUpdates).toHaveLength(1);
    expect(dispatchedUpdates[0]?.dispatchedAt).toBeInstanceOf(Date);
  });

  it('file.deleted без key в payload → задача НЕ ставится (защитная ветка)', async () => {
    const row = makeRow(10, {
      eventType: 'file.deleted',
      aggregateType: 'file',
      aggregateId: 'f-10',
      payload: {},
    });
    selectRows([row]);
    const gateways = makeGateways();

    await drain(buildDispatcher(gateways));

    expect(mocks.enqueueFileCleanup).not.toHaveBeenCalled();
    // Событие всё равно обработано и помечено dispatched.
    expect(dispatchedUpdates).toHaveLength(1);
  });

  it('storage.quota_warning → telegram.notifyStorageQuotaWarning (eventId/tenantId/payload) + dispatched', async () => {
    const row = makeRow(11, {
      eventType: 'storage.quota_warning',
      aggregateType: 'storage',
      aggregateId: TENANT_ID,
      payload: { v: 1, tenantId: TENANT_ID, usedBytes: 920, maxBytes: 1000, percent: 92 },
    });
    selectRows([row]);
    const gateways = makeGateways();
    const telegram: TelegramStub = {
      handleOrderEvent: vi.fn(),
      notifyStorageQuotaWarning: vi.fn().mockResolvedValue({ sent: 1, skipped: false }),
    };

    await drain(buildDispatcher(gateways, telegram));

    expect(telegram.notifyStorageQuotaWarning).toHaveBeenCalledWith({
      eventId: '11',
      tenantId: TENANT_ID,
      payload: row.payload,
    });
    // Заказ-процессор не дёргается; email/push-шаблон для storage.quota_warning не картирован.
    expect(telegram.handleOrderEvent).not.toHaveBeenCalled();
    expect(mocks.enqueueNotification).not.toHaveBeenCalled();
    expect(dispatchedUpdates).toHaveLength(1);
    expect(dispatchedUpdates[0]?.dispatchedAt).toBeInstanceOf(Date);
  });

  it('storage.quota_warning: ошибка telegram → событие НЕ помечено dispatched (повтор на следующем драйн)', async () => {
    const row = makeRow(12, {
      eventType: 'storage.quota_warning',
      aggregateType: 'storage',
      aggregateId: TENANT_ID,
      payload: { percent: 90 },
    });
    selectRows([row]);
    const gateways = makeGateways();
    const telegram: TelegramStub = {
      handleOrderEvent: vi.fn(),
      notifyStorageQuotaWarning: vi.fn().mockRejectedValue(new Error('telegram down')),
    };

    await drain(buildDispatcher(gateways, telegram));

    expect(telegram.notifyStorageQuotaWarning).toHaveBeenCalledOnce();
    // T08: dispatched-маркировки нет; вместо неё учёт попытки (attempts=1).
    expect(dispatchedUpdates).toHaveLength(1);
    expect(dispatchedUpdates[0]?.attempts).toBe(1);
    expect(dispatchedUpdates[0]?.dispatchedAt).toBeUndefined();
  });
});