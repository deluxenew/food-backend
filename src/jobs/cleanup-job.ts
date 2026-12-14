import { and, isNotNull, lt, or } from 'drizzle-orm';
import { db } from '../database/connection';
import { idempotencyKeys } from '../database/schema/public/idempotency-keys';
import { refreshTokens } from '../database/schema/public/refresh-tokens';
import { passwordResetTokens } from '../database/schema/public/password-reset-tokens';
import { outboxEvents } from '../database/schema/public/outbox-events';

const DAY_MS = 86_400_000;
/** Просроченные/отозванные refresh-токены: храним 30 дней после истечения (окно аудита). */
const REFRESH_RETENTION_MS = 30 * DAY_MS;
/** Использованные/просроченные токены сброса пароля: храним 1 день (одноразовые). */
const PASSWORD_RESET_RETENTION_MS = 1 * DAY_MS;
/** Обработанные outbox-события: храним 7 дней (окно sync:resume). */
const OUTBOX_RETENTION_MS = 7 * DAY_MS;

export interface CleanupResult {
  idempotencyKeys: number;
  refreshTokens: number;
  passwordResetTokens: number;
  outboxEvents: number;
}

/**
 * Ночная очистка истёкших технических строк (public-схема):
 *  - idempotency_keys — по TTL (expiresAt, 24ч);
 *  - refresh_tokens — истёкшие или отозванные/ротированные старше retention;
 *  - password_reset_tokens — использованные или истёкшие старше retention;
 *  - outbox_events — обработанные (dispatchedAt) старше retention.
 *
 * Запускается cron-джобой BullMQ '30 4 * * *' (воркер-процесс, JobsModule).
 * Каждый DELETE атомарен; независимые таблицы — общая транзакция не нужна.
 */
export async function runCleanup(): Promise<CleanupResult> {
  const now = Date.now();

  const idempotency = await db
    .delete(idempotencyKeys)
    .where(lt(idempotencyKeys.expiresAt, new Date(now)))
    .returning({ key: idempotencyKeys.key });

  const refresh = await db
    .delete(refreshTokens)
    .where(
      or(
        lt(refreshTokens.expiresAt, new Date(now - REFRESH_RETENTION_MS)),
        and(isNotNull(refreshTokens.revokedAt), lt(refreshTokens.revokedAt, new Date(now - REFRESH_RETENTION_MS))),
      ),
    )
    .returning({ id: refreshTokens.id });

  const passwordReset = await db
    .delete(passwordResetTokens)
    .where(
      or(
        lt(passwordResetTokens.expiresAt, new Date(now - PASSWORD_RESET_RETENTION_MS)),
        and(isNotNull(passwordResetTokens.usedAt), lt(passwordResetTokens.usedAt, new Date(now - PASSWORD_RESET_RETENTION_MS))),
      ),
    )
    .returning({ id: passwordResetTokens.id });

  const outbox = await db
    .delete(outboxEvents)
    .where(and(isNotNull(outboxEvents.dispatchedAt), lt(outboxEvents.dispatchedAt, new Date(now - OUTBOX_RETENTION_MS))))
    .returning({ id: outboxEvents.id });

  return {
    idempotencyKeys: idempotency.length,
    refreshTokens: refresh.length,
    passwordResetTokens: passwordReset.length,
    outboxEvents: outbox.length,
  };
}