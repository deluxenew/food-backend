import { kopecksToRubbles } from '../../common/money/money';

/**
 * Проекции событий для /client (namespace витрины).
 *
 * Инвариант безопасности: анонимный/гостевой клиент НЕ должен получать
 * сырые outbox-payload'ы (customerId чужих заказов, полные суммы, очереди).
 * наружу идут только whitelist-поля конкретного заказа, на который сокет подписан.
 */
export interface ClientProjectedEvent {
  /** Имя socket-события (двоеточия, как в /staff). */
  event: string;
  payload: Record<string, unknown>;
}

type Payload = Record<string, unknown>;

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Чистая функция: eventType outbox → проекция для /client.
 * null — событие в /client не отправлять:
 *  - queue.updated обрабатывается диспетчером отдельно (fan-out по positions[]);
 *  - неизвестные типы — наружу ничего;
 *  - payload без orderId — не к кому адресовать.
 */
export function projectClientEvent(eventType: string, payload: Payload): ClientProjectedEvent | null {
  const orderId = str(payload.orderId);
  if (!orderId) return null;
  const orderNumber = num(payload.orderNumber);

  switch (eventType) {
    case 'order.created': {
      const totalKopecks = num(payload.totalKopecks);
      return {
        event: 'order:created',
        payload: {
          orderId,
          orderNumber,
          orderType: payload.orderType ?? null,
          status: 'CREATED',
          // Клиентская проекция — строка рублей (контракт REST-денег).
          total: totalKopecks !== null ? kopecksToRubbles(totalKopecks) : null,
        },
      };
    }
    case 'order.status_changed':
      return {
        event: 'order:status_changed',
        payload: { orderId, orderNumber, from: payload.from ?? null, to: payload.to ?? null },
      };
    case 'order.cancelled':
      return {
        event: 'order:cancelled',
        payload: { orderId, orderNumber, reason: payload.reason ?? null },
      };
    case 'queue.order_ready':
      return {
        event: 'order:ready',
        payload: { orderId, orderNumber },
      };
    case 'payment.paid':
      return {
        event: 'payment:paid',
        payload: { orderId, status: 'PAID' },
      };
    case 'courier.geo_lost': {
      // K2: алерт «связь с курьером потеряна» (watchdog, source='active_order' —
      // единственный случай с orderId; source='shift' отсекается выше: нет orderId).
      // Whitelist: только факты заказа, без courierName/персданных курьера.
      return {
        event: 'delivery:geo_lost',
        payload: { orderId, orderNumber },
      };
    }
    case 'queue.updated':
      // Fan-out по positions[] делает диспетчер — здесь намеренно null.
      return null;
    default:
      return null;
  }
}