/**
 * Избранное и адреса клиента (R1.4b): доступ ТОЛЬКО к своей карточке
 * (по пользователю tenant-scoped), tenant-изоляция через withTenantTx.
 */
import { Injectable } from '@nestjs/common';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { withTenantTx } from '../../database/with-tenant-tx';
import { customers } from '../../database/schema/tenant/customers';
import { products } from '../../database/schema/tenant/products';
import { customerFavorites } from '../../database/schema/tenant/customer-favorites';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { identityForUser } from './customer-resolver';
import { addAddress, assertAddressLimit, parseAddresses, removeAddress, updateAddress, type Address } from './addresses';
import type { AddressDto } from './dto/client-data.dto';

export interface FavoriteItem {
  productId: string;
  name: string;
  slug: string;
  imageUrl: string | null;
  basePrice: string;
  createdAt: string;
}

@Injectable()
export class ClientDataService {
  /** Карточка клиента текущего пользователя в тенанте (или 404). */
  private async ownCustomer(tenantId: string, userId: string): Promise<string> {
    const identity = await identityForUser(userId, tenantId);
    if (!identity) throw new AppError(ErrorCode.NOT_FOUND, 'Клиент не найден');
    return withTenantTx(tenantId, async (tx) => {
      const conditions = [eq(customers.tenantId, tenantId), isNull(customers.deletedAt)];
      const matches: string[] = [];
      if (identity.email) {
        const rows = await tx
          .select({ id: customers.id })
          .from(customers)
          .where(and(...conditions, sql`lower(${customers.email}) = ${identity.email.toLowerCase()}`))
          .limit(1);
        if (rows[0]) matches.push(rows[0].id);
      }
      if (identity.phone) {
        const rows = await tx
          .select({ id: customers.id })
          .from(customers)
          .where(and(...conditions, eq(customers.phone, identity.phone)))
          .limit(1);
        if (rows[0]) matches.push(rows[0].id);
      }
      const found = matches[0];
      if (!found) throw new AppError(ErrorCode.NOT_FOUND, 'Карточка клиента не найдена');
      return found;
    });
  }

  async listFavorites(tenantId: string, userId: string): Promise<FavoriteItem[]> {
    const customerId = await this.ownCustomer(tenantId, userId);
    return withTenantTx(tenantId, async (tx) => {
      const rows = await tx
        .select({
          productId: customerFavorites.productId,
          createdAt: customerFavorites.createdAt,
        })
        .from(customerFavorites)
        .where(eq(customerFavorites.customerId, customerId))
        .orderBy(desc(customerFavorites.createdAt))
        .limit(100);
      if (rows.length === 0) return [];
      const productRows = await tx
        .select({
          id: products.id,
          name: products.name,
          slug: products.slug,
          imageUrl: products.imageUrl,
          priceKopecks: products.priceKopecks,
        })
        .from(products)
        .where(eq(products.tenantId, tenantId))
        .limit(500);
      const byId = new Map(productRows.map((p) => [p.id, p]));
      const { kopecksToRubbles } = await import('../../common/money/money');
      return rows.flatMap((row) => {
        const product = byId.get(row.productId);
        if (!product) return [];
        return [{
          productId: product.id,
          name: product.name,
          slug: product.slug,
          imageUrl: product.imageUrl,
          basePrice: kopecksToRubbles(product.priceKopecks),
          createdAt: row.createdAt.toISOString(),
        }];
      });
    });
  }

  async addFavorite(tenantId: string, userId: string, productId: string): Promise<{ productId: string; added: boolean }> {
    const customerId = await this.ownCustomer(tenantId, userId);
    return withTenantTx(tenantId, async (tx) => {
      const [product] = await tx
        .select({ id: products.id })
        .from(products)
        .where(and(eq(products.id, productId), eq(products.tenantId, tenantId), eq(products.isAvailable, true), isNull(products.deletedAt)))
        .limit(1);
      if (!product) throw new AppError(ErrorCode.VALIDATION_ERROR, 'Товар недоступен');
      const existing = await tx
        .select({ id: customerFavorites.id })
        .from(customerFavorites)
        .where(and(eq(customerFavorites.customerId, customerId), eq(customerFavorites.productId, productId)))
        .limit(1);
      if (existing.length > 0) return { productId, added: false }; // идемпотентно
      await tx.insert(customerFavorites).values({ customerId, productId });
      return { productId, added: true };
    });
  }

  async removeFavorite(tenantId: string, userId: string, productId: string): Promise<{ productId: string; deleted: boolean }> {
    const customerId = await this.ownCustomer(tenantId, userId);
    return withTenantTx(tenantId, async (tx) => {
      const deleted = await tx
        .delete(customerFavorites)
        .where(and(eq(customerFavorites.customerId, customerId), eq(customerFavorites.productId, productId)))
        .returning({ id: customerFavorites.id });
      if (deleted.length === 0) throw new AppError(ErrorCode.NOT_FOUND, 'Товар не найден в избранном');
      return { productId, deleted: true };
    });
  }

  private async readAddresses(tenantId: string, customerId: string): Promise<Address[]> {
    return withTenantTx(tenantId, async (tx) => {
      const [row] = await tx.select({ addresses: customers.addresses }).from(customers).where(eq(customers.id, customerId)).limit(1);
      return parseAddresses(row?.addresses);
    });
  }

  private async writeAddresses(tenantId: string, customerId: string, addresses: readonly Address[]): Promise<void> {
    await withTenantTx(tenantId, async (tx) => {
      await tx
        .update(customers)
        .set({ addresses: [...addresses], updatedAt: new Date() })
        .where(eq(customers.id, customerId));
    });
  }

  async listAddresses(tenantId: string, userId: string): Promise<Address[]> {
    const customerId = await this.ownCustomer(tenantId, userId);
    return this.readAddresses(tenantId, customerId);
  }

  async addAddress(tenantId: string, userId: string, dto: AddressDto): Promise<Address> {
    const customerId = await this.ownCustomer(tenantId, userId);
    const addresses = await this.readAddresses(tenantId, customerId);
    const next = addAddress(addresses, dto);
    await this.writeAddresses(tenantId, customerId, next);
    return next[next.length - 1]!;
  }

  async updateAddress(tenantId: string, userId: string, id: string, dto: AddressDto): Promise<Address> {
    const customerId = await this.ownCustomer(tenantId, userId);
    const addresses = await this.readAddresses(tenantId, customerId);
    const next = updateAddress(addresses, id, dto);
    await this.writeAddresses(tenantId, customerId, next);
    return next.find((address) => address.id === id)!;
  }

  async removeAddress(tenantId: string, userId: string, id: string): Promise<{ id: string; deleted: boolean }> {
    const customerId = await this.ownCustomer(tenantId, userId);
    const addresses = await this.readAddresses(tenantId, customerId);
    const next = removeAddress(addresses, id);
    await this.writeAddresses(tenantId, customerId, next);
    return { id, deleted: true };
  }

  /** ручная проверка лимита (для unit/административных вызовов). */
  assertAddressLimit = assertAddressLimit;
}
