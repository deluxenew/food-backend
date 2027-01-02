import { describe, expect, it } from 'vitest';
import { projectClientEvent } from './client-event-projector';

/**
 * Проекции /client: whitelist-поля, никаких customerId и полных очередей.
 */
describe('projectClientEvent', () => {
  it('order.created → order:created с проекцией (копейки → строка рублей)', () => {
    const result = projectClientEvent('order.created', {
      v: 1,
      orderId: 'order-1',
      orderNumber: 42,
      customerId: 'secret-customer',
      totalKopecks: 25000,
      orderType: 'TAKEAWAY',
    });
    expect(result).toEqual({
      event: 'order:created',
      payload: { orderId: 'order-1', orderNumber: 42, orderType: 'TAKEAWAY', status: 'CREATED', total: '250.00' },
    });
    // Whitelist: customerId и totalKopecks наружу не попадают.
    expect(result?.payload).not.toHaveProperty('customerId');
    expect(result?.payload).not.toHaveProperty('totalKopecks');
  });

  it('order.status_changed → order:status_changed { from, to }', () => {
    const result = projectClientEvent('order.status_changed', {
      v: 1,
      orderId: 'order-1',
      orderNumber: 42,
      from: 'CONFIRMED',
      to: 'COOKING',
      customerId: 'secret',
    });
    expect(result).toEqual({
      event: 'order:status_changed',
      payload: { orderId: 'order-1', orderNumber: 42, from: 'CONFIRMED', to: 'COOKING' },
    });
  });

  it('order.cancelled → order:cancelled { reason }', () => {
    const result = projectClientEvent('order.cancelled', {
      v: 1,
      orderId: 'order-1',
      orderNumber: 7,
      reason: 'не сошлись',
      customerId: 'secret',
    });
    expect(result).toEqual({
      event: 'order:cancelled',
      payload: { orderId: 'order-1', orderNumber: 7, reason: 'не сошлись' },
    });
  });

  it('queue.order_ready → order:ready', () => {
    const result = projectClientEvent('queue.order_ready', {
      v: 1,
      orderId: 'order-1',
      orderNumber: 9,
      customerId: 'secret',
    });
    expect(result).toEqual({ event: 'order:ready', payload: { orderId: 'order-1', orderNumber: 9 } });
  });

  it('payment.paid → payment:paid { status: PAID } (без сумм)', () => {
    const result = projectClientEvent('payment.paid', {
      v: 1,
      orderId: 'order-1',
      amountKopecks: 25000,
      customerId: 'secret',
    });
    expect(result).toEqual({ event: 'payment:paid', payload: { orderId: 'order-1', status: 'PAID' } });
  });

  it('queue.updated → null (fan-out делает диспетчер)', () => {
    expect(projectClientEvent('queue.updated', { v: 1, tenantId: 't', positions: [{ orderId: 'o', position: 1, eta: 5 }] })).toBeNull();
  });

  it('K2: courier.geo_lost → delivery:geo_lost (whitelist: без courierName/ageSeconds)', () => {
    const result = projectClientEvent('courier.geo_lost', {
      v: 1,
      courierId: 'courier-1',
      courierName: 'Иван',
      source: 'active_order',
      ageSeconds: 200,
      orderId: 'order-1',
      orderNumber: 42,
    });
    expect(result).toEqual({
      event: 'delivery:geo_lost',
      payload: { orderId: 'order-1', orderNumber: 42 },
    });
    // Персданные курьера и тех-параметры наружу не попадают.
    expect(result?.payload).not.toHaveProperty('courierName');
    expect(result?.payload).not.toHaveProperty('courierId');
    expect(result?.payload).not.toHaveProperty('ageSeconds');
  });

  it('K2: courier.geo_lost без orderId (source=shift) → null', () => {
    expect(projectClientEvent('courier.geo_lost', { v: 1, courierId: 'c1', courierName: 'Иван', source: 'shift', ageSeconds: 90 })).toBeNull();
  });

  it('неизвестный тип → null (в /client не отправлять)', () => {
    expect(projectClientEvent('tenant.suspended', { tenantId: 't' })).toBeNull();
    expect(projectClientEvent('subscription.renewed', { subscriptionId: 's' })).toBeNull();
  });

  it('payload без orderId → null (нельзя адресовать заказу)', () => {
    expect(projectClientEvent('order.created', { v: 1, orderNumber: 1, totalKopecks: 100 })).toBeNull();
  });
});