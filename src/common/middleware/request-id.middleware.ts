import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { requestContext } from '../context/request-context';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- расширение express.Request для Nest-мидлварей.
  namespace Express {
    interface Request {
      id?: string;
      /** Сырое тело (verify: true) — для хеша идемпотентности. */
      rawBody?: Buffer;
    }
  }
}

const HEADER = 'x-request-id';
const UUID_PATTERN = /^[0-9a-f-]{36}$/i;

@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const incoming = req.headers[HEADER];
    // pino-http проставляет req.id до мидлварей (тип ReqId) — валидируем и переиспользуем.
    const existing = typeof req.id === 'string' ? req.id : undefined;
    const requestId =
      existing ?? (typeof incoming === 'string' && UUID_PATTERN.test(incoming) ? incoming : randomUUID());

    req.id = requestId;
    res.setHeader(HEADER, requestId);

    requestContext.run({ requestId }, () => next());
  }
}