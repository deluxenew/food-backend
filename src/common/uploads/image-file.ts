import { AppError, ErrorCode } from '../errors/app-error';

/** Минимальный срез multer-файла (memoryStorage) — без связи с @types/multer. */
export interface MulterFile {
  buffer: Buffer;
  mimetype: string;
  size: number;
}

/** Лимит 5 МБ — совпадает с multer limits в контроллерах (фото меню, аватар). */
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

/** Whitelist форматов: mimetype → расширение файла. */
const ALLOWED_TYPES: ReadonlyMap<string, string> = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
]);

/**
 * Проверка сигнатур (magic bytes) без зависимостей: содержимое должно
 * соответствовать заявленному mimetype, иначе подделка формата проходит
 * whitelist по заголовку multipart.
 */
function matchesMagicBytes(buffer: Buffer, mimetype: string): boolean {
  if (mimetype === 'image/png') {
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    return buffer.length >= signature.length && buffer.subarray(0, signature.length).equals(signature);
  }
  if (mimetype === 'image/jpeg') {
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimetype === 'image/webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
      buffer.subarray(8, 12).toString('latin1') === 'WEBP'
    );
  }
  return false;
}

/**
 * Валидация загруженной картинки (общая для фото меню и аватара пользователя,
 * O1): наличие файла, лимит 5 МБ, whitelist mimetype (JPEG/PNG/WebP),
 * соответствие magic bytes. Возвращает валидированный файл и расширение.
 * Ошибки: VALIDATION_ERROR (нет файла), FILE_TOO_LARGE (>5 МБ),
 * FILE_TYPE_INVALID (формат вне whitelist / magic bytes не совпадают).
 */
export function assertImageFile(file: MulterFile | undefined): { file: MulterFile; ext: string } {
  if (!file) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'Файл не передан (multipart-поле "file")');
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new AppError(ErrorCode.FILE_TOO_LARGE, 'Файл больше 5 МБ');
  }
  const ext = ALLOWED_TYPES.get(file.mimetype);
  if (!ext) {
    throw new AppError(ErrorCode.FILE_TYPE_INVALID, 'Допустимые форматы фото: JPEG, PNG, WebP');
  }
  if (!matchesMagicBytes(file.buffer, file.mimetype)) {
    throw new AppError(ErrorCode.FILE_TYPE_INVALID, 'Содержимое файла не соответствует заявленному формату');
  }
  return { file, ext };
}
