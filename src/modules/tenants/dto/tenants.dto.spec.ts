/**
 * B-SA2 unit: DTO-схемы платформенных инвойсов и статусов подписки.
 * Поведенческие инварианты (даты не сдвигаются при смене статуса, renew даёт
 * PENDING-инвойс, CANCELLED ≠ отмена тенанта) покрыты e2e
 * test/e2e/platform-subscriptions.e2e-spec.ts на реальной БД.
 */
import { describe, expect, it } from 'vitest';
import { invoiceQuerySchema, subscriptionStatusPatchSchema } from './tenants.dto';

describe('B-SA2: DTO платформенных подписок и инвойсов', () => {
  it('invoiceQuery: дефолты пагинации и фильтры tenantId/status', () => {
    expect(invoiceQuerySchema.parse({})).toMatchObject({ page: 1, pageSize: 20 });
    expect(invoiceQuerySchema.parse({ status: 'PAID' }).status).toBe('PAID');
    expect(invoiceQuerySchema.parse({ status: 'VOID' }).status).toBe('VOID');
    expect(invoiceQuerySchema.safeParse({ status: 'REFUNDED' }).success).toBe(false);
    expect(invoiceQuerySchema.safeParse({ tenantId: 'not-uuid' }).success).toBe(false);
    expect(invoiceQuerySchema.safeParse({ pageSize: 101 }).success).toBe(false);
    expect(invoiceQuerySchema.safeParse({ page: 0 }).success).toBe(false);
    // Фильтры опциональны — пустой query валиден.
    expect(invoiceQuerySchema.safeParse({ tenantId: '11111111-1111-4111-8111-111111111111' }).success).toBe(true);
  });

  it('subscriptionStatusPatch: только ACTIVE/PAST_DUE/CANCELLED (статусы тенанта — не статусы подписки)', () => {
    expect(subscriptionStatusPatchSchema.parse({ status: 'PAST_DUE' }).status).toBe('PAST_DUE');
    expect(subscriptionStatusPatchSchema.parse({ status: 'ACTIVE' }).status).toBe('ACTIVE');
    expect(subscriptionStatusPatchSchema.safeParse({ status: 'CANCELLED' }).success).toBe(true);
    expect(subscriptionStatusPatchSchema.safeParse({ status: 'SUSPENDED' }).success).toBe(false);
    expect(subscriptionStatusPatchSchema.safeParse({ status: 'CANCEL' }).success).toBe(false);
    expect(subscriptionStatusPatchSchema.safeParse({}).success).toBe(false);
  });
});