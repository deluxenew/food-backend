/** R2.1a: сводка лояльности клиента (баланс, настройки, история операций). */
import { Injectable } from '@nestjs/common';
import { desc, eq } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { tenantSettings } from '../../database/schema/tenant/tenant-settings';
import { loyaltyAccounts } from '../../database/schema/tenant/loyalty-accounts';
import { loyaltyTransactions } from '../../database/schema/tenant/loyalty-transactions';
import { resolveOwnCustomerId } from '../client-data/own-customer';
import { parseLoyaltySettings, type LoyaltySettings } from './loyalty';

export interface LoyaltyHistoryEntry {
  id: string;
  type: string;
  points: number;
  balanceAfter: number;
  orderId: string | null;
  comment: string | null;
  createdAt: string;
}

export interface LoyaltySummary {
  balance: number;
  settings: LoyaltySettings;
  history: LoyaltyHistoryEntry[];
}

@Injectable()
export class LoyaltyService {
  async getMyLoyalty(tenantId: string, userId: string): Promise<LoyaltySummary> {
    const customerId = await resolveOwnCustomerId(tenantId, userId);
    return withTenantTx(tenantId, async (tx) => {
      const [settings] = await tx
        .select({ loyaltySettings: tenantSettings.loyaltySettings })
        .from(tenantSettings)
        .where(eq(tenantSettings.tenantId, tenantId))
        .limit(1);
      const [account] = await tx
        .select({ balance: loyaltyAccounts.balancePoints })
        .from(loyaltyAccounts)
        .where(eq(loyaltyAccounts.customerId, customerId))
        .limit(1);
      const rows = await tx
        .select({
          id: loyaltyTransactions.id,
          type: loyaltyTransactions.type,
          points: loyaltyTransactions.points,
          balanceAfter: loyaltyTransactions.balanceAfter,
          orderId: loyaltyTransactions.orderId,
          comment: loyaltyTransactions.comment,
          createdAt: loyaltyTransactions.createdAt,
        })
        .from(loyaltyTransactions)
        .where(eq(loyaltyTransactions.customerId, customerId))
        .orderBy(desc(loyaltyTransactions.createdAt))
        .limit(50);
      return {
        balance: account?.balance ?? 0,
        settings: parseLoyaltySettings(settings?.loyaltySettings),
        history: rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
      };
    });
  }
}
