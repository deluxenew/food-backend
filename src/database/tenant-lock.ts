import { sql } from 'drizzle-orm';
import type { TenantTx } from './with-tenant-tx';

/**
 * Seed пространства advisory-локов очереди (отличен от outbox-диспетчера 420001).
 * Коллизии между тенантами пренебрежимо маловероятны; даже если случатся —
 * это всего лишь лишняя сериализация мутаций очереди.
 */
const QUEUE_LOCK_SEED = 420002;

/**
 * Сериализация мутаций очереди в рамках тенанта: pg_advisory_xact_lock
 * (held до конца транзакции, reentrant внутри одной транзакции).
 *
 * Зачем: ensureQueueItem выдаёт позицию как MAX(position)+1 — два Concurrent
 * CONFIRM разных заказов получили бы одинаковую позицию (phantom-вставка не
 * видна FOR UPDATE). Advisory-лок закрывает гонку «двух планшетов» и
 * «CONFIRM + advance» одновременно.
 *
 * ПРАВИЛО ПОРЯДКА ЛОКОВ (deadlock-free): любая транзакция, трогающая и
 * orders, и queueItems, обязана брать этот лок ПЕРВЫМ (до FOR UPDATE строк).
 * Вызывающие: orders.updateStatus (CONFIRMED/COOKING/COMPLETED), cancelOrder,
 * queue.recompute/advanceOrder/completeOrder.
 */
export async function lockTenantQueue(tx: TenantTx, tenantId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${tenantId}::text, ${QUEUE_LOCK_SEED}::bigint))`);
}