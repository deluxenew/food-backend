/** Чистые helpers QR-заказа за столом. */

/** Нормализация подписи стола: трим, схлопывание пробелов, верхний регистр для кода. */
export function normalizeTableLabel(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').slice(0, 40);
}

/**
 * URL QR-кода: web-клиент открывает меню точки с контекстом стола.
 * base — публичный сайт (например, https://food.example.com).
 */
export function buildTableQrUrl(base: string, tenantSlug: string, qrToken: string): string {
  const root = base.replace(/\/+$/, '');
  const params = new URLSearchParams({ tenant: tenantSlug, table: qrToken });
  return `${root}/client/menu?${params.toString()}`;
}
