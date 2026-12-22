import { Injectable } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { customers } from '../../database/schema/tenant/customers';
import { orders } from '../../database/schema/tenant/orders';
import { hexEquals, sha256Hex } from '../../common/security/hashing';

/** Доказательства владения заказом (гостевой токен и/или CUSTOMER-JWT). */
export interface OrderAccessProof {
  customerUserId?: string;
  /** Email из access-JWT (L2): совпадение с email карточки клиента тенанта. */
  customerEmail?: string;
  /**
   * A3: claim emailVerified из JWT (аккаунт С паролем). Email-ветка
   * verifyOrderAccess срабатывает ТОЛЬКО при true: passwordless-гость
   * (создан по чужому телефону через customerEntry) не доказывает владение
   * email'ом. Гостевой orderToken-proof не зависит от этого флага.
   */
  emailVerified?: boolean;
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
 *
 * A3: email-ветка работает ТОЛЬКО для парольных аккаунтов
 * (proof.emailVerified === true, claim из access-JWT). Passwordless-гость
 * (passwordHash NULL) не может подписаться по email: его аккаунт мог быть
 * создан через customerEntry по чужому телефону. Гостевой orderToken-proof
 * не изменился.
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

      // CUSTOMER-JWT (L2+A3): email пользователя ↔ карточка клиента заказа.
      // ТОЛЬКО для парольных аккаунтов (emailVerified === true): passwordless-
      // гость не доказывает владение email'ом (аккаунт мог создан по чужому
      // телефону). Старые токены без claim → false → ветка выключена до
      // перелогина (ожидаемое поведение, docs/realtime.md).
      if (proof.emailVerified === true && proof.customerEmail && row.customerId) {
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

      // Гостевой токен: sha256(token) против хеша в БД (S15: constant time).
      if (proof.orderToken && row.customerAccessTokenHash && hexEquals(sha256Hex(proof.orderToken), row.customerAccessTokenHash)) {
        return true;
      }

      return false;
    });
  }
}