import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';
import { AppError, ErrorCode } from '../errors/app-error';
import type { StorageProvider } from './storage-provider';

/** Тело ответа GetObject: Readable SDK c transformToByteArray (AWS SDK v3). */
interface SdkStreamBody extends Readable {
  transformToByteArray(): Promise<Uint8Array>;
}

/** Параметры подключения к Яндекс.Облако Object Storage (S3-совместимый). */
export interface YandexCloudStorageConfig {
  bucket: string;
  region: string;
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * Хранилище Яндекс.Облака Object Storage через @aws-sdk/client-s3 (чистый JS,
 * без нативной компиляции). Особенности Яндекса:
 *  - forcePathStyle: true (виртуальный стиль адресации не поддерживается);
 *  - публичное чтение: ACL 'public-read' на каждый объект при загрузке
 *    (бакет настроен на анонимный Objects:GetObject — см. docs/deployment.md);
 *  - публичный URL: <endpoint>/<bucket>/<key> (path-style).
 * Ключи уже префиксованы тенантом (tenant-<tenantId>/...) — изоляция на уровне путей.
 */
export class YandexCloudStorageProvider implements StorageProvider {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly endpoint: string;

  constructor(config: YandexCloudStorageConfig, client?: S3Client) {
    this.bucket = config.bucket;
    this.endpoint = config.endpoint.replace(/\/+$/, '');
    this.client =
      client ??
      new S3Client({
        endpoint: this.endpoint,
        region: config.region,
        credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
        forcePathStyle: true,
      });
  }

  async upload(buffer: Buffer, key: string, contentType: string): Promise<string> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: buffer,
        ContentType: contentType,
        ACL: 'public-read',
      }),
    );
    return this.getPublicUrl(key);
  }

  async get(key: string): Promise<{ buffer: Buffer; contentType: string }> {
    const response = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const body = response.Body;
    if (!body) {
      throw new AppError(ErrorCode.INTERNAL, 'Хранилище вернуло пустое тело файла');
    }
    return {
      buffer: Buffer.from(await (body as SdkStreamBody).transformToByteArray()),
      contentType: response.ContentType ?? 'application/octet-stream',
    };
  }

  /** S3 DeleteObject идемпотентен: повторное удаление отсутствующего ключа — успех. */
  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (error) {
      // 404 → «нет»; прочие ошибки (сеть/доступ) — проброс: не маскируем сбои.
      if ((error as { name?: string }).name === 'NotFound') return false;
      throw error;
    }
  }

  getPublicUrl(key: string): string {
    return `${this.endpoint}/${this.bucket}/${key}`;
  }

  async getSignedUrl(key: string, expiresInSeconds: number): Promise<string> {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
      expiresIn: expiresInSeconds,
    });
  }
}