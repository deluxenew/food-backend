import { Injectable } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { payments } from '../../database/schema/tenant/payments';
import { orders } from '../../database/schema/tenant/orders';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { kopecksToRubbles } from '../../common/money/money';
import { writeOutboxEvent } from '../outbox/outbox.service';
import { configuration } from '../../config/configuration';
import { listActiveTenantIds } from './public-tenants';
import { MockPaymentProvider } from './providers/mock.provider';
import { YooKassaProvider, CloudPaymentsProvider } from './providers/real.providers';
import type { PaymentProvider } from './providers/payment-provider';
import { hexEquals, sha256Hex } from '../../common/security/hashing';

/** S2: роли персонала — полный доступ к платежам тенанта (как в orders). */
const STAFF_ROLES = new Set(['TENANT_OWNER', 'MANAGER', 'STAFF']);

/** Доказательства владения заказом (тот же паттерн, что у GET /orders/:id). */
export interface PaymentAccessProof {
  /** Роль из access-JWT (если пользователь авторизован); null — аноним. */
  userRole: string | null;
  /** Гостевой customerAccessToken заказа (?token=); null — отсутствует. */
  token: string | null;
}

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
   *
   * S2: ownership-proof заказа — персонал (JWT) или гость со своим
   * customerAccessToken (?token=). Без доказательства — 403: раньше любой
   * аноним мог создавать интенты по перебору orderId.
   * Race двух одинаковых idempotency-key закрывает unique-индекс (миграция
   * 010): проигравший вставка получает 23505 и отдаёт уже созданный интент.
   */
  async createIntent(
    tenantId: string,
    input: { orderId: string | null; method: 'CASH' | 'CARD' | 'ONLINE'; provider?: string; idempotencyKey?: string },
    access: PaymentAccessProof,
  ): Promise<PaymentResponse> {
    if (!input.orderId) {
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        input.method === 'CASH' ? 'Для CASH обязателен orderId' : 'Для online-оплаты обязателен orderId',
      );
    }
    // Фиксируем non-null для замыканий (TS не переносит guard внутрь коллбэка).
    const orderId = input.orderId;

    // Идемпотентность по ключу (тот же ключ → тот же интент).
    // S2: найденный интент выдаётся ТОЛЬКО владельцу его заказа — до возврата
    // проверяем владение (чужой Idempotency-Key не раскрывает чужой платёж).
    if (input.idempotencyKey) {
      const existing = await withTenantTx(tenantId, async (tx) =>
        tx
          .select()
          .from(payments)
          .where(and(eq(payments.tenantId, tenantId), eq(payments.idempotencyKey, input.idempotencyKey!)))
          .limit(1),
      );
      if (existing[0]) {
        await assertOrderAccess(tenantId, existing[0].orderId, access);
        return toResponse(existing[0], null);
      }
    }

    let paymentRow: typeof payments.$inferSelect;
    let amountKopecks: number;
    try {
      const created = await withTenantTx(tenantId, async (tx) => {
        const [order] = await tx
          .select({
            id: orders.id,
            totalKopecks: orders.totalKopecks,
            customerAccessTokenHash: orders.customerAccessTokenHash,
          })
          .from(orders)
          .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
          .limit(1);
        if (!order) throw new AppError(ErrorCode.NOT_FOUND, 'Заказ не найден');
        // S2: гость платит только по СВОЕМУ заказу (доказательство — токен).
        assertOrderOwnership(order.customerAccessTokenHash, access);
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
      });
      paymentRow = created.paymentRow;
      amountKopecks = created.amountKopecks;
    } catch (err) {
      // S2: race idempotency-key — конкурент уже вставил строку (unique-индекс).
      if (isUniqueViolation(err) && input.idempotencyKey) {
        const existing = await withTenantTx(tenantId, async (tx) =>
          tx
            .select()
            .from(payments)
            .where(and(eq(payments.tenantId, tenantId), eq(payments.idempotencyKey, input.idempotencyKey!)))
            .limit(1),
        );
        if (existing[0]) {
          await assertOrderAccess(tenantId, existing[0].orderId, access);
          return toResponse(existing[0], null);
        }
      }
      throw err;
    }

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
    const tenantIds = await listActiveTenantIds();
    for (const tenantId of tenantIds) {
      const found = await withTenantTx(tenantId, async (tx) =>
        tx.select({ id: payments.id }).from(payments).where(eq(payments.providerPaymentId, providerPaymentId)).limit(1),
      );
      if (found[0]) return this.handleWebhook(tenantId, providerPaymentId, status);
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

  /**
   * S2: просмотр платежа — персонал (JWT) или гость со customerAccessToken
   * заказа этого платежа. Раньше любой авторизованный пользователь тенанта
   * читал чужие платежи (IDOR в границе роли).
   */
  async getPayment(tenantId: string, paymentId: string, access: PaymentAccessProof): Promise<PaymentResponse> {
    return withTenantTx(tenantId, async (tx) => {
      const [row] = await tx
        .select()
        .from(payments)
        .where(and(eq(payments.id, paymentId), eq(payments.tenantId, tenantId)))
        .limit(1);
      if (!row) throw new AppError(ErrorCode.NOT_FOUND, 'Платёж не найден');

      const isStaff = access.userRole !== null && STAFF_ROLES.has(access.userRole);
      if (!isStaff) {
        // Гостевой proof: sha256(token) против хеша заказа этого платежа.
        // Платёж без заказа (subscription) гостю недоступен в принципе.
        let hashMatch = false;
        if (row.orderId !== null && access.token !== null) {
          const [proofRow] = await tx
            .select({ customerAccessTokenHash: orders.customerAccessTokenHash })
            .from(orders)
            .where(and(eq(orders.id, row.orderId), eq(orders.tenantId, tenantId)))
            .limit(1);
          const hash = proofRow?.customerAccessTokenHash ?? null;
          // S15: constant-time сравнение (hexEquals), не ===.
          hashMatch = hash !== null && hexEquals(sha256Hex(access.token), hash);
        }
        if (!hashMatch) {
          throw new AppError(ErrorCode.FORBIDDEN, 'Нет доступа к платежу (нужен customerAccessToken заказа)');
        }
      }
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

/**
 * S2: загрузить заказ и проверить владение перед выдачей существующего
 * платежа по Idempotency-Key (защита от чужого ключа → чужой интент).
 */
async function assertOrderAccess(tenantId: string, orderId: string | null, access: PaymentAccessProof): Promise<void> {
  if (!orderId) throw new AppError(ErrorCode.NOT_FOUND, 'Заказ не найден');
  await withTenantTx(tenantId, async (tx) => {
    const [order] = await tx
      .select({ customerAccessTokenHash: orders.customerAccessTokenHash })
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
      .limit(1);
    if (!order) throw new AppError(ErrorCode.NOT_FOUND, 'Заказ не найден');
    assertOrderOwnership(order.customerAccessTokenHash, access);
  });
}

/** S2: проверка владения заказом гостем — sha256(token) против хеш-колонки (S15: constant time). */
function assertOrderOwnership(orderTokenHash: string | null, access: PaymentAccessProof): void {
  const isStaff = access.userRole !== null && STAFF_ROLES.has(access.userRole);
  if (isStaff) return;
  const hashMatch = access.token !== null && orderTokenHash !== null && hexEquals(sha256Hex(access.token), orderTokenHash);
  if (!hashMatch) {
    throw new AppError(ErrorCode.FORBIDDEN, 'Нет доступа к заказу (нужен customerAccessToken)');
  }
}

/** S2: error-код PostgreSQL unique-violation (23505) — race идемпотентного ключа. */
function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505';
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