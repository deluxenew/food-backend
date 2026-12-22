/**
 * Юнит: StorageModule — фабрика провайдера по env STORAGE_PROVIDER.
 * configuration замокана: 'local' → LocalStorageProvider (UPLOAD_DIR/API_PUBLIC_URL),
 * 'yandex_cloud' (полный набор ключей) → YandexCloudStorageProvider;
 * неполный набор при yandex_cloud → ошибка (защита от обхода env-валидации).
 * DI-проведка: Test.createTestingModule резолвит токен STORAGE_PROVIDER.
 */
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const configMock = vi.hoisted(() => ({
  STORAGE_PROVIDER: 'local',
  UPLOAD_DIR: './uploads',
  API_PUBLIC_URL: 'http://api.local',
  YANDEX_CLOUD_BUCKET: undefined as string | undefined,
  YANDEX_CLOUD_REGION: 'ru-central1',
  YANDEX_CLOUD_ENDPOINT: 'https://storage.yandexcloud.net',
  YANDEX_CLOUD_ACCESS_KEY_ID: undefined as string | undefined,
  YANDEX_CLOUD_SECRET_ACCESS_KEY: undefined as string | undefined,
}));

vi.mock('../../config/configuration', () => ({
  configuration: () => configMock,
  resetConfiguration: () => {},
}));

import { createStorageProvider, STORAGE_PROVIDER, StorageModule } from './storage.module';
import { LocalStorageProvider } from './local.storage';
import { YandexCloudStorageProvider } from './yandex-cloud.storage';

describe('StorageModule (фабрика провайдеров)', () => {
  beforeEach(() => {
    configMock.STORAGE_PROVIDER = 'local';
    configMock.UPLOAD_DIR = './uploads';
    configMock.API_PUBLIC_URL = 'http://api.local';
    configMock.YANDEX_CLOUD_BUCKET = undefined;
    configMock.YANDEX_CLOUD_ACCESS_KEY_ID = undefined;
    configMock.YANDEX_CLOUD_SECRET_ACCESS_KEY = undefined;
  });

  it("STORAGE_PROVIDER=local → LocalStorageProvider с UPLOAD_DIR/API_PUBLIC_URL", () => {
    const provider = createStorageProvider();
    expect(provider).toBeInstanceOf(LocalStorageProvider);
    expect(provider.getPublicUrl('a/b.png')).toBe('http://api.local/uploads/a/b.png');
  });

  it('STORAGE_PROVIDER=yandex_cloud (полный набор) → YandexCloudStorageProvider', () => {
    configMock.STORAGE_PROVIDER = 'yandex_cloud';
    configMock.YANDEX_CLOUD_BUCKET = 'shawarma-platform-files';
    configMock.YANDEX_CLOUD_ACCESS_KEY_ID = 'ak';
    configMock.YANDEX_CLOUD_SECRET_ACCESS_KEY = 'sk';
    const provider = createStorageProvider();
    expect(provider).toBeInstanceOf(YandexCloudStorageProvider);
    expect(provider.getPublicUrl('t/a.png')).toBe('https://storage.yandexcloud.net/shawarma-platform-files/t/a.png');
  });

  it('yandex_cloud без ключей → ошибка (защита от обхода env-валидации)', () => {
    configMock.STORAGE_PROVIDER = 'yandex_cloud';
    expect(() => createStorageProvider()).toThrowError(/YANDEX_CLOUD_BUCKET/);
  });

  it('DI: токен STORAGE_PROVIDER резолвится из StorageModule', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [StorageModule] }).compile();
    expect(moduleRef.get(STORAGE_PROVIDER)).toBeInstanceOf(LocalStorageProvider);
    await moduleRef.close();
  });
});