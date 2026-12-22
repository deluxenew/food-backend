import { Module } from '@nestjs/common';
import { configuration } from '../../config/configuration';
import { LocalStorageProvider } from './local.storage';
import type { StorageProvider } from './storage-provider';
import { YandexCloudStorageProvider } from './yandex-cloud.storage';

/** DI-токен провайдера хранилища (инжект: @Inject(STORAGE_PROVIDER)). */
export const STORAGE_PROVIDER = 'STORAGE_PROVIDER';

/**
 * Фабрика провайдера по env STORAGE_PROVIDER:
 *  - 'local'         → LocalStorageProvider (диск UPLOAD_DIR);
 *  - 'yandex_cloud'  → YandexCloudStorageProvider (Object Storage; ключи
 *    гарантированы env-схемой — superRefine требует их при yandex_cloud).
 * Токен 'STORAGE_PROVIDER' экспортируется StorageModule — модули хранилища
 * импортируют StorageModule, контроллеры — нет (арх-правило storage-границ).
 */
export function createStorageProvider(): StorageProvider {
  const env = configuration();
  if (env.STORAGE_PROVIDER === 'yandex_cloud') {
    // env.schema superRefine уже гарантирует наличие всех YANDEX_CLOUD_*;
    // проверки здесь — защита от прямого вызова фабрики в обходе валидации.
    const { YANDEX_CLOUD_BUCKET: bucket, YANDEX_CLOUD_ACCESS_KEY_ID: accessKeyId, YANDEX_CLOUD_SECRET_ACCESS_KEY: secretAccessKey } = env;
    if (!bucket || !accessKeyId || !secretAccessKey) {
      throw new Error('STORAGE_PROVIDER=yandex_cloud требует YANDEX_CLOUD_BUCKET/ACCESS_KEY_ID/SECRET_ACCESS_KEY');
    }
    return new YandexCloudStorageProvider({
      bucket,
      region: env.YANDEX_CLOUD_REGION,
      endpoint: env.YANDEX_CLOUD_ENDPOINT,
      accessKeyId,
      secretAccessKey,
    });
  }
  return new LocalStorageProvider(env.UPLOAD_DIR, env.API_PUBLIC_URL);
}

@Module({
  providers: [{ provide: STORAGE_PROVIDER, useFactory: createStorageProvider }],
  exports: [STORAGE_PROVIDER],
})
export class StorageModule {}