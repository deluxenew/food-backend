import { Injectable } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { db } from '../../database/connection';
import { tenants } from '../../database/schema/public/tenants';
import { payments } from '../../database/schema/tenant/payments';
import { orders } from '../../database/schema/tenant/orders';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { kopecksToRubbles } from '../../common/money/money';
import { writeOutboxEvent } from '../outbox/outbox.service';
import { configuration } from '../../config/configuration';
import { MockPaymentProvider } from './providers/mock.provider';
import { YooKassaProvider, CloudPaymentsProvider } from './providers/real.providers';
import type { PaymentProvider } from './providers/payment-provider';

export interface PaymentResponse {
  id: string;
  orderId: string | null;
  method: string;
  status: string;
  amount: string;
  provider: string;
  providerPaymentId: string | null;
  confirmationUrl: string | null;
  paidAt: string | null;
  createdAt: string;
}

@Injectable()
export class PaymentsService {
  private readonly providers: Map<string, PaymentProvider>;

  constructor() {
    this.providers = new Map<string, PaymentProvider>([
      ['mock', new MockPaymentProvider()],
      ['yookassa', new YooKassaProvider()],
      ['cloudpayments', new CloudPaymentsProvider()],
    ]);
  }

  /** Выбор провайдера: явный из запроса или MOCK_PAYMENTS из env. */
  getProvider(name: string | undefined): PaymentProvider {
    const resolved = name ?? (configuration().MOCK_PAYMENTS ? 'mock' : 'yookassa');
    const provider = this.providers.get(resolved);
    if (!provider) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, `Неизвестный провайдер: ${resolved}`);
    }
    return provider;
  }

  /**
   * Создание платёжного интента: запись PENDING в той же транзакции,
   * затем вызов провайдера (снаружи tx — внешний I/O не в транзакции).
   * Idempotency-Key → повтор возвращает существующий интент.
   */
  async createIntent(
    tenantId: string,
    input: { orderId: string | null; method: 'CASH' | 'CARD' | 'ONLINE'; provider?: string; idempotencyKey?: string },
  ): Promise<PaymentResponse> {
    if (input.method === 'CASH' && !input.orderId) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Для CASH обязателен orderId');
    }

    // Идемпотентность по ключу (тот же ключ → тот же интент).
    if (input.idempotencyKey) {
      const existing = await withTenantTx(tenantId, async (tx) =>
        tx
          .select()
          .from(payments)
          .where(and(eq(payments.tenantId, tenantId), eq(payments.idempotencyKey, input.idempotencyKey!)))
          .limit(1),
      );
      if (existing[0]) return toResponse(existing[0], null);
    }

    const { paymentRow, amountKopecks } = await withTenantTx(tenantId, async (tx) => {
      if (input.orderId) {
        const [order] = await tx
          .select({ id: orders.id, totalKopecks: orders.totalKopecks })
          .from(orders)
          .where(and(eq(orders.id, input.orderId), eq(orders.tenantId, tenantId)))
          .limit(1);
        if (!order) throw new AppError(ErrorCode.NOT_FOUND, 'Заказ не найден');
        const [row] = await tx
          .insert(payments)
          .values({
            tenantId,
            orderId: order.id,
            method: input.method,
            status: 'PENDING',
            amountKopecks: order.totalKopecks,
            provider: input.provider ?? 'mock',
            idempotencyKey: input.idempotencyKey ?? null,
          })
          .returning();
        return { paymentRow: row!, amountKopecks: order.totalKopecks };
      }
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Для online-оплаты обязателен orderId');
    });

    const provider = this.getProvider(input.provider);
    const intent = await provider.createIntent({
      paymentId: paymentRow.id,
      tenantId,
      orderId: input.orderId,
      amountKopecks,
      description: `Заказ ${paymentRow.id}`,
    });

    const updated = await withTenantTx(tenantId, async (tx) => {
      const [row] = await tx
        .update(payments)
        .set({ providerPaymentId: intent.providerPaymentId, provider: provider.name, updatedAt: new Date() })
        .where(eq(payments.id, paymentRow.id))
        .returning();

      if (intent.autoPaid) {
        await this.markPaid(tx, tenantId, row!.id, intent.providerPaymentId);
      }
      return row!;
    });

    return toResponse(updated, intent.confirmationUrl);
  }

  /**
   * Webhook провайдера: проверка подписи (в контроллере), дедуп по
   * providerPaymentId (повторный webhook идемпотентен), outbox-событие.
   */
  async handleWebhook(tenantId: string, providerPaymentId: string, status: 'succeeded' | 'failed'): Promise<PaymentResponse> {
    return withTenantTx(tenantId, async (tx) => {
      const [payment] = await tx
        .select()
        .from(payments)
        .where(and(eq(payments.tenantId, tenantId), eq(payments.providerPaymentId, providerPaymentId)))
        .for('update')
        .limit(1);
      if (!payment) throw new AppError(ErrorCode.NOT_FOUND, 'Платёж не найден');

      // Дедупликация: повторный webhook того же статуса — no-op.
      if ((status === 'succeeded' && payment.status === 'PAID') || (status === 'failed' && payment.status === 'FAILED')) {
        return toResponse(payment, null);
      }

      if (status === 'succeeded') {
        await this.markPaid(tx, tenantId, payment.id, providerPaymentId);
      } else {
        await tx
          .update(payments)
          .set({ status: 'FAILED', updatedAt: new Date() })
          .where(eq(payments.id, payment.id));
        await writeOutboxEvent(tx, {
          eventType: 'payment.failed',
          aggregateType: 'payment',
          aggregateId: payment.id,
          tenantId,
          payload: { v: 1, paymentId: payment.id, orderId: payment.orderId },
        });
      }

      const [updated] = await tx.select().from(payments).where(eq(payments.id, payment.id)).limit(1);
      return toResponse(updated!, null);
    });
  }

  /**
   * Webhook по providerPaymentId: тенант неизвестен (провайдер не шлёт
   * tenant-заголовки), поэтому перебираем ACTIVE-тенанты и ищем платёж.
   * providerPaymentId уникален по своей природе — коллизия исключена.
   */
  async handleWebhookByProviderId(providerPaymentId: string, status: 'succeeded' | 'failed'): Promise<PaymentResponse> {
    const tenantRows = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.status, 'ACTIVE'));
    for (const tenant of tenantRows) {
      const found = await withTenantTx(tenant.id, async (tx) =>
        tx.select({ id: payments.id }).from(payments).where(eq(payments.providerPaymentId, providerPaymentId)).limit(1),
      );
      if (found[0]) return this.handleWebhook(tenant.id, providerPaymentId, status);
    }
    throw new AppError(ErrorCode.NOT_FOUND, 'Платёж не найден');
  }

  /** История платежей точки (персонал, админ-панель). */
  async listPayments(tenantId: string, limit = 100): Promise<PaymentResponse[]> {
    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .select()
        .from(payments)
        .where(eq(payments.tenantId, tenantId))
        .orderBy(desc(payments.createdAt))
        .limit(limit);
      return rows.map((r) => toResponse(r, null));
    });
  }

  async getPayment(tenantId: string, paymentId: string): Promise<PaymentResponse> {
    return withTenantTx(tenantId, async (tx) => {
      const [row] = await tx
        .select()
        .from(payments)
        .where(and(eq(payments.id, paymentId), eq(payments.tenantId, tenantId)))
        .limit(1);
      if (!row) throw new AppError(ErrorCode.NOT_FOUND, 'Платёж не найден');
      return toResponse(row, null);
    });
  }

  /** PAID + outbox payment.paid (вызывается внутри чужой транзакции). */
  private async markPaid(executor: Parameters<typeof writeOutboxEvent>[0], tenantId: string, paymentId: string, providerPaymentId: string): Promise<void> {
    const [row] = await executor
      .update(payments)
      .set({ status: 'PAID', paidAt: new Date(), providerPaymentId, updatedAt: new Date() })
      .where(eq(payments.id, paymentId))
      .returning();
    await writeOutboxEvent(executor, {
      eventType: 'payment.paid',
      aggregateType: 'payment',
      aggregateId: paymentId,
      tenantId,
      // orderId в payload — иначе проекция /client не адресует заказ (гость
      // не узнает об оплате); payment.failed его уже несёт.
      payload: { v: 1, paymentId, providerPaymentId, orderId: row?.orderId ?? null },
    });
  }
}

function toResponse(row: typeof payments.$inferSelect, confirmationUrl: string | null): PaymentResponse {
  return {
    id: row.id,
    orderId: row.orderId,
    method: row.method,
    status: row.status,
    amount: kopecksToRubbles(row.amountKopecks),
    provider: row.provider,
    providerPaymentId: row.providerPaymentId,
    confirmationUrl,
    paidAt: row.paidAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}