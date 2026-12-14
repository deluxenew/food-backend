/**
 * Юнит: NotificationsService.send — адресация каналов и резолв customerId.
 * Покрывает: customerId из input (обычный путь), резолв из тенантового заказа
 * по vars.orderId (queue.order_ready / status_changed без customerId в
 * payload), пропуск при гостевом/ненайденном заказе, отсутствие шаблона.
 * Все внешние зависимости замоканы (db/каналы/хелпер) — инфраструктура не нужна.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationsService, type SendNotificationInput } from './notifications.service';
import type { WebPushChannel } from './channels/webpush.channel';
import type { EmailChannel } from './channels/email.channel';
import type { SmsChannel } from './channels/sms.channel';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const ORDER_ID = '22222222-2222-4222-8222-222222222222';
const CUSTOMER_ID = '33333333-3333-4333-8333-333333333333';

const mocks = vi.hoisted(() => ({
  /** Строка шаблона из public.notification_templates (null — шаблон не найден). */
  templateRow: null as Record<string, unknown> | null,
  resolveOrderCustomerId: vi.fn(),
  webpushSend: vi.fn(),
  emailSend: vi.fn(),
  smsSend: vi.fn(),
  /** Значения insert в notification_log (проверка адресации журнала). */
  logInserts: [] as Array<Record<string, unknown>>,
  logUpdates: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../database/connection', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve(mocks.templateRow ? [mocks.templateRow] : []),
        }),
      }),
    }),
    insert: () => ({
      values: (values: Record<string, unknown>) => ({
        returning: () => {
          mocks.logInserts.push(values);
          return Promise.resolve([{ id: `log-${mocks.logInserts.length}` }]);
        },
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: () => {
          mocks.logUpdates.push(values);
          return Promise.resolve();
        },
      }),
    }),
  },
}));
vi.mock('./order-customer', () => ({ resolveOrderCustomerId: mocks.resolveOrderCustomerId }));
vi.mock('./channels/webpush.channel', () => ({ WebPushChannel: class {} }));
vi.mock('./channels/email.channel', () => ({ EmailChannel: class {} }));
vi.mock('./channels/sms.channel', () => ({ SmsChannel: class {} }));

function makeService(): NotificationsService {
  return new NotificationsService(
    { send: mocks.webpushSend } as unknown as WebPushChannel,
    { send: mocks.emailSend } as unknown as EmailChannel,
    { send: mocks.smsSend } as unknown as SmsChannel,
  );
}

/** Шаблон order_ready (PUSH) — как в сее. */
function seedOrderReadyTemplate(): void {
  mocks.templateRow = {
    slug: 'order_ready',
    titleTemplate: 'Заказ №{{orderNumber}} готов',
    bodyTemplate: 'Заказ №{{orderNumber}} готов!',
    channels: ['PUSH'],
    isActive: true,
  };
}

describe('notifications.service (юнит)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.templateRow = null;
    mocks.logInserts = [];
    mocks.logUpdates = [];
    mocks.resolveOrderCustomerId.mockResolvedValue(CUSTOMER_ID);
    mocks.webpushSend.mockResolvedValue({ sent: 1, failed: 0 });
  });

  it('customerId в input: без резолва из заказа, журнал и PUSH с этим customerId', async () => {
    seedOrderReadyTemplate();
    await makeService().send({
      tenantId: TENANT_ID,
      templateSlug: 'order_ready',
      customerId: CUSTOMER_ID,
      vars: { orderNumber: 5 },
    });

    expect(mocks.resolveOrderCustomerId).not.toHaveBeenCalled();
    expect(mocks.webpushSend).toHaveBeenCalledWith(TENANT_ID, { title: 'Заказ №5 готов', body: 'Заказ №5 готов!' }, CUSTOMER_ID, null);
    expect(mocks.logInserts[0]).toEqual(expect.objectContaining({ customerId: CUSTOMER_ID, channel: 'PUSH', status: 'QUEUED' }));
    // QUEUED → SENT после успешной отправки.
    expect(mocks.logUpdates[0]).toEqual(expect.objectContaining({ status: 'SENT' }));
  });

  it('customerId нет, есть vars.orderId: резолв из тенантового заказа (путь queue.order_ready)', async () => {
    seedOrderReadyTemplate();
    await makeService().send({
      tenantId: TENANT_ID,
      templateSlug: 'order_ready',
      customerId: null,
      vars: { v: 1, orderId: ORDER_ID, orderNumber: 7 },
    });

    expect(mocks.resolveOrderCustomerId).toHaveBeenCalledWith(TENANT_ID, ORDER_ID);
    // Каналы и журнал адресуются резолвнутым customerId.
    expect(mocks.webpushSend).toHaveBeenCalledWith(TENANT_ID, expect.any(Object), CUSTOMER_ID, null);
    expect(mocks.logInserts[0]).toEqual(expect.objectContaining({ customerId: CUSTOMER_ID }));
  });

  it('заказ гостевой/не найден (резолв null): лог + пропуск, каналы не дёргаются', async () => {
    seedOrderReadyTemplate();
    mocks.resolveOrderCustomerId.mockResolvedValue(null);

    await makeService().send({
      tenantId: TENANT_ID,
      templateSlug: 'order_ready',
      customerId: null,
      vars: { orderId: ORDER_ID, orderNumber: 7 },
    });

    expect(mocks.resolveOrderCustomerId).toHaveBeenCalledWith(TENANT_ID, ORDER_ID);
    expect(mocks.webpushSend).not.toHaveBeenCalled();
    expect(mocks.logInserts).toHaveLength(0);
  });

  it('customerId нет и orderId в payload нет: пропуск без похода в БД тенанта', async () => {
    seedOrderReadyTemplate();

    await makeService().send({
      tenantId: TENANT_ID,
      templateSlug: 'order_ready',
      vars: { orderNumber: 9 },
    });

    expect(mocks.resolveOrderCustomerId).not.toHaveBeenCalled();
    expect(mocks.webpushSend).not.toHaveBeenCalled();
    expect(mocks.logInserts).toHaveLength(0);
  });

  it('шаблон не найден: ранний выход, резолв и каналы не вызываются', async () => {
    const input: SendNotificationInput = { tenantId: TENANT_ID, templateSlug: 'no-such', customerId: null, vars: { orderId: ORDER_ID } };
    await makeService().send(input);

    expect(mocks.resolveOrderCustomerId).not.toHaveBeenCalled();
    expect(mocks.webpushSend).not.toHaveBeenCalled();
  });

  it('канал EMAIL без email: лог FAILED не пишется, отправка пропускается', async () => {
    mocks.templateRow = {
      slug: 'order_cancelled',
      titleTemplate: 'Отмена',
      bodyTemplate: 'Отмена заказа',
      channels: ['EMAIL'],
      isActive: true,
    };
    await makeService().send({ tenantId: TENANT_ID, templateSlug: 'order_cancelled', customerId: CUSTOMER_ID, vars: {} });

    expect(mocks.emailSend).not.toHaveBeenCalled();
    // QUEUED → SENT всё равно ставится (канал отработал без ошибки, просто не отправил).
    expect(mocks.logUpdates[0]).toEqual(expect.objectContaining({ status: 'SENT' }));
  });
});