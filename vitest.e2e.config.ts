import { defineConfig } from 'vitest/config';
import swc from 'unplugin-swc';

export default defineConfig({
  // esbuild НЕ поддерживает emitDecoratorMetadata: Nest-DI не может
  // резолвить зависимости по типам параметров конструктора.
  // SWC эмитит метаданные декораторов (опции берутся из tsconfig.json).
  plugins: [swc.vite()],
  test: {
    // Глоб tinyglobby: '**/' не матчит файлы непосредственно в каталоге.
    include: ['test/e2e/**/*.e2e-spec.ts', 'test/e2e/*.e2e-spec.ts'],
    environment: 'node',
    // Реальные PostgreSQL/Redis: подъём/проверка в globalSetup.
    globalSetup: ['test/setup/test-infra.ts'],
    // STORAGE_PROVIDER=local принудительно (e2e не ходит в реальный бакет;
    // .env может содержать yandex_cloud — см. сам файл).
    setupFiles: ['test/setup/e2e-storage-local.ts', 'test/setup/reset-rate-limits.ts', 'test/setup/e2e-cleanup-accounts.ts'],
    testTimeout: 30000,
    hookTimeout: 60000,
    fileParallelism: false,
  },
});