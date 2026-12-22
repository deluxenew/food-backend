import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { configuration } from '../../config/configuration';
import { AppError, ErrorCode } from '../errors/app-error';
import { buildAllowedOrigins, isOriginAllowed } from '../http/cors-origins';

/**
 * S3: CSRF-защита cookie-эндпоинтов (POST /auth/refresh, POST /auth/logout).
 *
 * Cookie refresh_token прикладывается браузером АВТОМАТИЧЕСКИ (credentials:
 * 'include') — классический CSRF-вектор. SameSite=Lax уже отсекает кросс-сайтовые
 * POST в современных браузерах, но защита строится в глубину:
 *
 *  1. Обязательный кастомный заголовок `X-Requested-With` (непустое значение).
 *     Браузер с чужого origin НЕ может поставить кастомный заголовок без CORS
 *     preflight; CORS whitelist (тот же Origin-предикат, что в main.ts)
 *     preflight чужому origin не пропустит → запрос отваливается.
 *  2. Если заголовок Origin прислан (cross-site и same-origin POST от браузера
 *     его несут) — он обязан быть в Origin-whitelist (платформа + тенанты +
 *     dev-localhost), иначе 403. Не-браузерные клиенты (curl, e2e, скрипты)
 *     Origin не присылают — проверка их не касается, но заголовок из п.1
 *     обязателен для всех.
 */
export const CSRF_MARKER_HEADER = 'x-requested-with';

@Injectable()
export class CookieCsrfGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();

    const marker = req.headers[CSRF_MARKER_HEADER];
    const value = Array.isArray(marker) ? marker[0] : marker;
    if (!value) {
      throw new AppError(ErrorCode.FORBIDDEN, 'Требуется заголовок X-Requested-With (CSRF-защита)');
    }

    const origin = req.headers.origin;
    if (origin && !isOriginAllowed(origin, buildAllowedOrigins(configuration()), configuration())) {
      throw new AppError(ErrorCode.FORBIDDEN, 'Origin не разрешён (CSRF-защита)');
    }

    return true;
  }
}