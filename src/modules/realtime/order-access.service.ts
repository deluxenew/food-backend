import { Injectable } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { customers } from '../../database/schema/tenant/customers';
import { orders } from '../../database/schema/tenant/orders';
import { sha256Hex } from '../../common/security/hashing';

/** Доказательства владения заказом (гостевой токен и/или CUSTOMER-JWT). */
export interface OrderAccessProof {
  customerUserId?: string;
  /** Email из access-JWT (L2): совпадение с email карточки клиента тенанта. */
  customerEmail?: string;
  orderToken?: string;
}

/**
 * Проверка владения заказом для realtime-подписок /client.
 * Доступ ТОЛЬКО через withTenantTx (арх-правило тенантовых таблиц).
 * Сверка гостевого токена — sha256(token) === customer_access_token_hash
 * (plaintext в БД не хранится).
 *
 * L2 (JWT-only): sub платформу пользователя НЕ равен orders.customerId
 * (id карточки клиента — отдельная UUID-строка тенанта). Единственное
 * доказательство владения по JWT — email: карточка клиента заводится при
 * customerRegister с тем же email, email платформы уникален.
 */
@Injectable()
export class OrderAccessService {
  async verifyOrderAccess(tenantId: string, orderId: string, proof: OrderAccessProof): Promise<boolean> {
    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .select({ id: orders.id, customerId: orders.customerId, customerAccessTokenHash: orders.customerAccessTokenHash })
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
        .limit(1);
      const row = rows[0];
      if (!row) return false;

      // CUSTOMER-JWT: заказ принадлежит пользователю (запасная прямая сверка).
      if (proof.customerUserId && row.customerId && row.customerId === proof.customerUserId) return true;

      // CUSTOMER-JWT (L2): email пользователя ↔ карточка клиента заказа.
      if (proof.customerEmail && row.customerId) {
        const [card] = await tx
          .select({ id: customers.id })
          .from(customers)
          .where(
            and(
              eq(customers.tenantId, tenantId),
              eq(customers.email, proof.customerEmail),
              isNull(customers.deletedAt),
            ),
          )
          .limit(1);
        if (card && card.id === row.customerId) return true;
      }

      // Гостевой токен: sha256(token) === хеш в БД.
      if (proof.orderToken && row.customerAccessTokenHash && sha256Hex(proof.orderToken) === row.customerAccessTokenHash) {
        return true;
      }

      return false;
    });
  }
}