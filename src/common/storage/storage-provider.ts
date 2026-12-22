/**
 * Абстракция хранилища файлов (фазы «Файлы в облаке»).
 *
 * Реализации: LocalStorageProvider (диск, UPLOAD_DIR) и YandexCloudStorageProvider
 * (Яндекс.Облако Object Storage, S3-совместимый API). Провайдер выбирается
 * переменной окружения STORAGE_PROVIDER в StorageModule — бизнес-код зависит
 * только от этого интерфейса (добавление другого облака не требует его менять).
 *
 * Ключ файла — относительный путь без «..» (например,
 * `tenant-<tenantId>/menu/<uuid>.jpg`); изоляция тенанта — на уровне префикса ключа.
 */
export interface StorageProvider {
  /** Загрузка файла; возвращает публичный URL. */
  upload(buffer: Buffer, key: string, contentType: string): Promise<string>;
  /** Получение файла (буфер + contentType). */
  get(key: string): Promise<{ buffer: Buffer; contentType: string }>;
  /** Удаление файла. Идемпотентно: отсутствующий файл — не ошибка. */
  delete(key: string): Promise<void>;
  /** Проверка существования файла. */
  exists(key: string): Promise<boolean>;
  /** Публичный URL (чтение без авторизации — все картинки платформы публичны). */
  getPublicUrl(key: string): string;
  /** Подписанная ссылка для временного доступа (seconds). */
  getSignedUrl(key: string, expiresInSeconds: number): Promise<string>;
}