import { Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { withTenantTx } from '../../database/with-tenant-tx';
import { restaurantTables } from '../../database/schema/tenant/tables';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { normalizeTableLabel } from './table-qr';

export interface CreateTableInput {
  label: string;
  seats?: number | null;
}

/** Столы и QR-токены для заказа за столом (DINE_IN). */
@Injectable()
export class TablesService {
  async create(tenantId: string, input: CreateTableInput) {
    const label = normalizeTableLabel(input.label);
    if (!label) throw new AppError(ErrorCode.VALIDATION_ERROR, 'Укажите название стола');
    const qrToken = randomBytes(16).toString('base64url');
    return withTenantTx(tenantId, async (tx) => {
      const [created] = await tx
        .insert(restaurantTables)
        .values({ tenantId, label, seats: input.seats ?? null, qrToken })
        .returning();
      return created;
    });
  }

  async list(tenantId: string) {
    return withTenantTx(tenantId, (tx) =>
      tx
        .select()
        .from(restaurantTables)
        .where(eq(restaurantTables.tenantId, tenantId))
        .orderBy(restaurantTables.label),
    );
  }

  async regenerateToken(tenantId: string, tableId: string) {
    const qrToken = randomBytes(16).toString('base64url');
    return withTenantTx(tenantId, async (tx) => {
      const [updated] = await tx
        .update(restaurantTables)
        .set({ qrToken, updatedAt: new Date() })
        .where(and(eq(restaurantTables.id, tableId), eq(restaurantTables.tenantId, tenantId)))
        .returning();
      if (!updated) throw new AppError(ErrorCode.NOT_FOUND, 'Стол не найден');
      return updated;
    });
  }

  /** Публичное разрешение QR-токена в стол (в контексте тенанта из X-Tenant-Slug). */
  async resolveByToken(tenantId: string, token: string) {
    return withTenantTx(tenantId, async (tx) => {
      const [table] = await tx
        .select({
          id: restaurantTables.id,
          label: restaurantTables.label,
          active: restaurantTables.active,
        })
        .from(restaurantTables)
        .where(
          and(
            eq(restaurantTables.tenantId, tenantId),
            eq(restaurantTables.qrToken, token),
          ),
        )
        .limit(1);
      if (!table || !table.active) {
        throw new AppError(ErrorCode.NOT_FOUND, 'QR-код стола недействителен');
      }
      return { tableId: table.id, label: table.label };
    });
  }
}
