/**
 * setupFiles e2e: хранилище ВСЕГДА LocalStorageProvider (STORAGE_PROVIDER=local).
 *
 * .env может содержать STORAGE_PROVIDER=yandex_cloud + ключи бакета — e2e не
 * должен ходить в реальный Object Storage: assertions(files/avatar-upload/
 * admin-menu) проверяют /uploads-статiku и файлы на диске UPLOAD_DIR.
 * process.env задаётся ДО импорта тест-файлов, а dotenv (configuration())
 * не перезаписывает уже заданные переменные — local побеждает .env.
 */
process.env.STORAGE_PROVIDER = 'local';