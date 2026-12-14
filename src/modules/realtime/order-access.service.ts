import { Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { orders } from '../../database/schema/tenant/orders';
import { sha256Hex } from '../../common/security/hashing';

/** Доказательства владения заказом (гостевой токен и/или CUSTOMER-JWT). */
export interface OrderAccessProof {
  customerUserId?: string;
  orderToken?: string;
}

/**
 * Проверка владения заказом для realtime-подписок /client.
 * Доступ ТОЛЬКО через withTenantTx (арх-правило тенантовых таблиц).
 * Сверка гостевого токена — sha256(token) === customer_access_token_hash
 * (plaintext в БД не хранится).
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

      // CUSTOMER-JWT: заказ принадлежит пользователю.
      if (proof.customerUserId && row.customerId === proof.customerUserId) return true;

      // Гостевой токен: sha256(token) === хеш в БД.
      if (proof.orderToken && row.customerAccessTokenHash && sha256Hex(proof.orderToken) === row.customerAccessTokenHash) {
        return true;
      }

      return false;
    });
  }
}