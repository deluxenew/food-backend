import { Injectable, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { AppError, ErrorCode } from '../errors/app-error';
import { requestContext } from '../context/request-context';
import { OPTIONAL_AUTH_KEY, PUBLIC_KEY, type JwtPayloadShape } from '../decorators/public.decorator';
import { JWT_VERIFY_OPTIONS } from '../auth/jwt-options';

@Injectable()
export class JwtAuthGuard {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets);
    if (isPublic) return true;

    const isOptional = this.reflector.getAllAndOverride<boolean>(OPTIONAL_AUTH_KEY, targets);

    const req = context.switchToHttp().getRequest<Request>();
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) {
      // Опциональный роут: анонимный доступ разрешён, пользователь не проставляется.
      if (isOptional) return true;
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Требуется авторизация');
    }

    let payload: JwtPayloadShape;
    try {
      // S9: жёсткая верификация — HS256 + issuer/audience (нет alg-substitution).
      payload = this.jwt.verify<JwtPayloadShape>(token, JWT_VERIFY_OPTIONS);
    } catch {
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Невалидный или просроченный access-токен');
    }

    requestContext.setUser({
      id: payload.sub,
      role: payload.role,
      tenantId: payload.tenantId,
      email: payload.email,
      // O2: семья текущей сессии — для гашения чужих семей при смене пароля.
      familyId: payload.familyId,
    });
    return true;
  }
}