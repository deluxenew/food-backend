import { config as loadDotenv } from 'dotenv';
import { validateEnv, type Env } from './env.schema';

// .env из корня проекта загружается один раз; уже заданные переменные
// окружения НЕ перезаписываются (важно для тестов и Docker).
loadDotenv();

let cached: Env | null = null;

/** Единственная точка доступа к конфигурации (validated env). */
export function configuration(): Env {
  if (!cached) cached = validateEnv();
  return cached;
}

/** Для тестов: сброс кеша конфигурации. */
export function resetConfiguration(): void {
  cached = null;
}