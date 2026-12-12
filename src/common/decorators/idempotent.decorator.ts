import { SetMetadata } from '@nestjs/common';

export const IDEMPOTENT_KEY = 'http:idempotent';

/**
 * POST-роут принимает Idempotency-Key: повтор с тем же ключом и тем же телом
 * возвращает сохранённый ответ; ключ с другим телом → 409 IDEMPOTENCY_CONFLICT.
 */
export const Idempotent = (): ReturnType<typeof SetMetadata> => SetMetadata(IDEMPOTENT_KEY, true);