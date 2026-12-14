import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { MulterError } from 'multer';
import { AppError } from '../errors/app-error';
import { requestContext } from '../context/request-context';

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = 'INTERNAL';
    let message = 'Внутренняя ошибка сервера';
    let details: unknown = null;

    if (exception instanceof AppError) {
      status = exception.httpStatus;
      code = exception.code;
      message = exception.message;
      details = exception.details;
    } else if (exception instanceof MulterError && exception.code === 'LIMIT_FILE_SIZE') {
      // Лимит multipart-загрузки (POST /admin/menu/uploads) → 413 по контракту.
      status = HttpStatus.PAYLOAD_TOO_LARGE;
      code = 'FILE_TOO_LARGE';
      message = 'Файл больше 5 МБ';
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      code = codeForStatus(status);
      const body = exception.getResponse();
      if (typeof body === 'string') {
        message = body;
      } else if (typeof body === 'object' && body !== null) {
        const obj = body as Record<string, unknown>;
        message = typeof obj.message === 'string' ? obj.message : exception.message;
        details = obj;
      }
    } else {
      this.logger.error(exception instanceof Error ? exception.stack : String(exception));
    }

    // В prod не раскрываем stack/внутренние детали.
    const isProd = process.env.NODE_ENV === 'production';
    const payload: Record<string, unknown> = {
      code,
      message,
      details: isProd && code === 'INTERNAL' ? null : details,
      requestId: requestContext.requestId() ?? req.id,
    };
    if (!isProd && !(exception instanceof AppError) && exception instanceof Error) {
      payload.stack = exception.stack;
    }

    res.status(status).json({ error: payload });
  }
}

function codeForStatus(status: number): string {
  if (status === 400) return 'VALIDATION_ERROR';
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 402) return 'PLAN_FEATURE_REQUIRED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409) return 'CONFLICT';
  if (status === 413) return 'FILE_TOO_LARGE';
  if (status === 415) return 'FILE_TYPE_INVALID';
  if (status === 429) return 'RATE_LIMITED';
  if (status === 422) return 'VALIDATION_ERROR';
  if (status === 504) return 'TIMEOUT';
  return 'INTERNAL';
}