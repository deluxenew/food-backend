import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { outboxEvents } from '../../database/schema/public/outbox-events';
import type { TenantTx } from '../../database/with-tenant-tx';

/** Контракт доменного события (outbox). payload типизирован, версия полем v. */
export const outboxEventSchema = z.object({
  v: z.literal(1).default(1),
  eventType: z.string().min(1).max(100),
  aggregateType: z.string().min(1).max(50),
  aggregateId: z.string().min(1).max(64),
  payload: z.record(z.string(), z.unknown()),
  tenantId: z.string().uuid().nullable(),
});

export type OutboxEventInput = Omit<z.infer<typeof outboxEventSchema>, 'v'>;

/**
 * Запись события ТОЛЬКО в той же транзакции, что и изменение состояния
 * (никаких emit после commit без outbox).
 * Чистая функция — работает и из DI-сервиса, и из скриптов (seed, provisioning),
 * и внутри withTenantTx (search_path включает public).
 */
export async function writeOutboxEvent(executor: TenantTx, input: OutboxEventInput): Promise<void> {
  await executor.insert(outboxEvents).values({
    tenantId: input.tenantId,
    eventType: input.eventType,
    aggregateType: input.aggregateType,
    aggregateId: input.aggregateId,
    payload: input.payload,
  });
}

@Injectable()
export class OutboxService {
  emit(executor: TenantTx, input: OutboxEventInput): Promise<void> {
    return writeOutboxEvent(executor, input);
  }
}