import { access, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError, ErrorCode } from '../errors/app-error';
import type { StorageProvider } from './storage-provider';

/** Whitelist расширений → contentType (те же форматы, что assertImageFile). */
const CONTENT_TYPES: ReadonlyMap<string, string> = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
]);

/**
 * Хранилище на локальном диске: UPLOAD_DIR/<key>, статика раздаётся
 * express.static('/uploads') из main.ts (CORP cross-origin). Публичный URL —
 * `${API_PUBLIC_URL}/uploads/<key>` (пустой базовый URL → относительный путь,
 * как в MenuUploadService/AvatarUploadService до выноса в провайдер).
 *
 * Подписанных ссылок нет: локальная статика публична — getSignedUrl отдаёт
 * тот же публичный URL (docs: все изображения платформы публичны на чтение).
 */
export class LocalStorageProvider implements StorageProvider {
  constructor(
    private readonly uploadsDir: string,
    private readonly publicBaseUrl: string,
  ) {}

  /**
   * Разрешение ключа внутри UPLOAD_DIR: ключ — относительный путь; «..»/абсолютные
   * пути запрещены (path traversal → VALIDATION_ERROR). resolve до сверки префикса.
   */
  private resolveSafe(key: string): string {
    const dir = path.resolve(this.uploadsDir);
    const resolved = path.resolve(dir, key);
    if (!resolved.startsWith(dir + path.sep)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Некорректный ключ файла');
    }
    return resolved;
  }

  async upload(buffer: Buffer, key: string, _contentType: string): Promise<string> {
    const target = this.resolveSafe(key);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, buffer);
    return this.getPublicUrl(key);
  }

  async get(key: string): Promise<{ buffer: Buffer; contentType: string }> {
    const buffer = await readFile(this.resolveSafe(key));
    const ext = path.extname(key).toLowerCase();
    return { buffer, contentType: CONTENT_TYPES.get(ext) ?? 'application/octet-stream' };
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(this.resolveSafe(key));
    } catch (error) {
      // Идемпотентность: файла нет — это успех (cleanup-джобы повторяют события).
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  async exists(key: string): Promise<boolean> {
    // Ключ валидируется ВНЕ catch: path traversal — ошибка, а не «false».
    const target = this.resolveSafe(key);
    try {
      await access(target);
      return true;
    } catch {
      return false;
    }
  }

  getPublicUrl(key: string): string {
    const base = this.publicBaseUrl.replace(/\/+$/, '');
    return base ? `${base}/uploads/${key}` : `/uploads/${key}`;
  }

  async getSignedUrl(key: string, _expiresInSeconds: number): Promise<string> {
    return this.getPublicUrl(key);
  }
}