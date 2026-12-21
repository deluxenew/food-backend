/**
 * Юнит: общий assertImageFile (src/common/uploads, O1) — валидация
 * загруженных картинок (фото меню + аватар пользователя):
 *  - нет файла → VALIDATION_ERROR;
 *  - размер >5 МБ → FILE_TOO_LARGE;
 *  - mimetype вне whitelist (jpeg/png/webp) → FILE_TYPE_INVALID;
 *  - magic bytes не соответствуют mimetype → FILE_TYPE_INVALID;
 *  - валидные png/jpeg/webp → возвращаются файл и расширение.
 */
import { describe, expect, it } from 'vitest';
import { assertImageFile, MAX_UPLOAD_BYTES, type MulterFile } from './image-file';
import { AppError, ErrorCode } from '../errors/app-error';

const TINY_PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
const TINY_JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xdb]), Buffer.alloc(8)]);
const TINY_WEBP = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBP', 'latin1'), Buffer.alloc(4)]);
const GIF_BYTES = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(8)]);

function makeFile(buffer: Buffer, mimetype: string): MulterFile {
  return { buffer, mimetype, size: buffer.length };
}

async function expectErrorCode(promise: Promise<unknown>, code: ErrorCode): Promise<AppError> {
  try {
    await promise;
  } catch (e) {
    expect(e).toBeInstanceOf(AppError);
    const err = e as AppError;
    expect(err.code).toBe(code);
    return err;
  }
  throw new Error('Ожидался AppError, но вызов не упал');
}

describe('assertImageFile (общая валидация загрузок)', () => {
  it('нет файла → VALIDATION_ERROR', async () => {
    const err = await expectErrorCode(Promise.resolve().then(() => assertImageFile(undefined)), ErrorCode.VALIDATION_ERROR);
    expect(err.message).toContain('Файл не передан');
  });

  it('размер >5 МБ → FILE_TOO_LARGE', async () => {
    const big = Buffer.alloc(MAX_UPLOAD_BYTES + 1, 1);
    const err = await expectErrorCode(
      Promise.resolve().then(() => assertImageFile(makeFile(big, 'image/png'))),
      ErrorCode.FILE_TOO_LARGE,
    );
    expect(err.message).toContain('5 МБ');
  });

  it('mimetype вне whitelist (GIF) → FILE_TYPE_INVALID', async () => {
    const err = await expectErrorCode(
      Promise.resolve().then(() => assertImageFile(makeFile(GIF_BYTES, 'image/gif'))),
      ErrorCode.FILE_TYPE_INVALID,
    );
    expect(err.message).toContain('JPEG, PNG, WebP');
  });

  it('PNG-байты с заявленным image/jpeg → FILE_TYPE_INVALID (magic bytes)', async () => {
    const err = await expectErrorCode(
      Promise.resolve().then(() => assertImageFile(makeFile(TINY_PNG, 'image/jpeg'))),
      ErrorCode.FILE_TYPE_INVALID,
    );
    expect(err.message).toContain('не соответствует');
  });

  it('валидный PNG → ext "png", файл возвращён', () => {
    const { file, ext } = assertImageFile(makeFile(TINY_PNG, 'image/png'));
    expect(ext).toBe('png');
    expect(file.buffer).toEqual(TINY_PNG);
  });

  it('валидный JPEG → ext "jpg"', () => {
    const { ext } = assertImageFile(makeFile(TINY_JPEG, 'image/jpeg'));
    expect(ext).toBe('jpg');
  });

  it('валидный WebP (RIFF/WEBP) → ext "webp"', () => {
    const { ext } = assertImageFile(makeFile(TINY_WEBP, 'image/webp'));
    expect(ext).toBe('webp');
  });
});
