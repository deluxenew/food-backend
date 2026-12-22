import express from 'express';
import path from 'node:path';

/**
 * Статика /uploads (файлы тенантов, аватары): CORP: cross-origin ставится
 * на ВСЕ ответы префикса, включая 404/fallthrough.
 *
 * При helmet по умолчанию выставляется CORP: same-origin; на 404 static
 * не применял setHeaders, и браузер блокировал отсутствующий файл как
 * ERR_BLOCKED_BY_RESPONSE.NotSameOrigin (вместо обычной ошибки картинки).
 * Публичное чтение изображений с домена фронтенда при этом сохраняется.
 */
export function mountUploadsStatic(app: express.Express, uploadDir: string): void {
  app.use('/uploads', (_req, res, next) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    next();
  });
  app.use('/uploads', express.static(path.resolve(uploadDir), { fallthrough: true }));
}
