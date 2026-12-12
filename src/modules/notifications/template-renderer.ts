/**
 * Рендер шаблона уведомлений: плейсхолдеры вида {{orderNumber}}.
 * Чистая функция — без I/O, тестируется юнит-тестами.
 * Неизвестный плейсхолдер остаётся как есть (не ломаем текст).
 */
export function renderTemplate(template: string, vars: Record<string, string | number | null | undefined>): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, key: string) => {
    const value = vars[key];
    if (value === null || value === undefined) return match;
    return String(value);
  });
}