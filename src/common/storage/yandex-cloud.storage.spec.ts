/**
 * Юнит: YandexCloudStorageProvider — S3-клиент замокан (vi.mock '@aws-sdk/client-s3':
 * команды — реальные классы, S3Client — заглушка, пишущая input в send-мок).
 * Покрытие: параметры PutObjectCommand (Bucket/Key/Body/ContentType/ACL public-read),
 * конфигурация клиента (endpoint/region/credentials/forcePathStyle — требование Яндекса),
 * формат публичного URL <endpoint>/<bucket>/<key>, get (Buffer из stream),
 * exists (HeadObject: NotFound → false, прочие ошибки → проброс), delete,
 * getSignedUrl через presigner (expiresIn).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendMock = vi.hoisted(() => vi.fn());
const clientArgs = vi.hoisted(() => [] as unknown[][]);
const presignMock = vi.hoisted(() => vi.fn(async (_client: unknown, _command: unknown, opts: unknown) => `https://signed.example/url?opts=${JSON.stringify(opts)}`));

vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  class FakeS3Client {
    readonly send = sendMock;
    constructor(...args: unknown[]) {
      clientArgs.push(args);
    }
  }
  return { ...actual, S3Client: FakeS3Client };
});

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: presignMock,
}));

import { PutObjectCommand } from '@aws-sdk/client-s3';
import { YandexCloudStorageProvider, type YandexCloudStorageConfig } from './yandex-cloud.storage';

const CONFIG: YandexCloudStorageConfig = {
  bucket: 'shawarma-platform-files',
  region: 'ru-central1',
  endpoint: 'https://storage.yandexcloud.net',
  accessKeyId: 'ak-test',
  secretAccessKey: 'sk-test',
};

describe('YandexCloudStorageProvider', () => {
  let provider: YandexCloudStorageProvider;

  beforeEach(() => {
    sendMock.mockReset();
    presignMock.mockClear();
    clientArgs.length = 0;
    provider = new YandexCloudStorageProvider(CONFIG);
  });

  it('конструктор: endpoint/region/credentials + forcePathStyle=true (требование Яндекса)', () => {
    expect(clientArgs).toHaveLength(1);
    const options = clientArgs[0]![0] as Record<string, unknown>;
    expect(options).toMatchObject({
      endpoint: 'https://storage.yandexcloud.net',
      region: 'ru-central1',
      forcePathStyle: true,
      credentials: { accessKeyId: 'ak-test', secretAccessKey: 'sk-test' },
    });
  });

  it('upload: PutObjectCommand c ACL public-read + ContentType; возврат публичного URL', async () => {
    sendMock.mockResolvedValueOnce({});
    const url = await provider.upload(Buffer.from('img'), 'tenant-t1/menu/a.jpg', 'image/jpeg');
    expect(url).toBe('https://storage.yandexcloud.net/shawarma-platform-files/tenant-t1/menu/a.jpg');
    expect(sendMock).toHaveBeenCalledTimes(1);
    const command = sendMock.mock.calls[0]![0] as PutObjectCommand;
    expect(command).toBeInstanceOf(PutObjectCommand);
    expect(command.input).toMatchObject({
      Bucket: 'shawarma-platform-files',
      Key: 'tenant-t1/menu/a.jpg',
      ContentType: 'image/jpeg',
      ACL: 'public-read',
    });
    expect(Buffer.from(command.input.Body as Uint8Array)).toEqual(Buffer.from('img'));
  });

  it('get: буфер из stream-тела + ContentType ответа', async () => {
    // Тело GetObject в SDK v3 — Readable c transformToByteArray (SdkStreamBody).
    sendMock.mockResolvedValueOnce({
      Body: { transformToByteArray: async () => new Uint8Array(Buffer.from('payload')) },
      ContentType: 'image/png',
    });
    const result = await provider.get('a/b.png');
    expect(result.buffer.toString()).toBe('payload');
    expect(result.contentType).toBe('image/png');
  });

  it('get: пустое тело → INTERNAL', async () => {
    sendMock.mockResolvedValueOnce({ Body: undefined, ContentType: 'image/png' });
    await expect(provider.get('a/b.png')).rejects.toThrowError(/пустое тело/);
  });

  it('delete: DeleteObjectCommand (идемпотентен на стороне S3)', async () => {
    sendMock.mockResolvedValueOnce({});
    await provider.delete('a/b.png');
    const command = sendMock.mock.calls[0]![0] as { input: Record<string, unknown> };
    expect(command.input).toMatchObject({ Bucket: 'shawarma-platform-files', Key: 'a/b.png' });
  });

  it('exists: HeadObject → true; NotFound → false; прочие ошибки пробрасываются', async () => {
    sendMock.mockResolvedValueOnce({});
    expect(await provider.exists('a.png')).toBe(true);

    sendMock.mockRejectedValueOnce(Object.assign(new Error('404'), { name: 'NotFound' }));
    expect(await provider.exists('missing.png')).toBe(false);

    sendMock.mockRejectedValueOnce(new Error('network down'));
    await expect(provider.exists('a.png')).rejects.toThrowError(/network down/);
  });

  it('getSignedUrl: presigner с expiresIn; хвостовой слэш endpoint нормализуется в URL', async () => {
    const url = await provider.getSignedUrl('a/b.png', 600);
    expect(presignMock).toHaveBeenCalledTimes(1);
    const opts = presignMock.mock.calls[0]![2] as { expiresIn: number };
    expect(opts).toEqual({ expiresIn: 600 });
    expect(url).toContain('https://signed.example/url');

    const slashed = new YandexCloudStorageProvider({ ...CONFIG, endpoint: 'https://storage.yandexcloud.net///' });
    expect(slashed.getPublicUrl('a/b.png')).toBe('https://storage.yandexcloud.net/shawarma-platform-files/a/b.png');
  });
});