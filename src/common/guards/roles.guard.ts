import { Injectable, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { AppError, ErrorCode } from '../errors/app-error';
import { requestContext } from '../context/request-context';
import { PUBLIC_KEY } from '../decorators/public.decorator';
import { ROLES_KEY } from '../decorators/roles.decorator';

@Injectable()
export class RolesGuard {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const required = this.reflector.getAllAndOverride<string[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required || required.length === 0) return true; // публичные для авторизованных роуты

    const user = requestContext.user();
    const req = context.switchToHttp().getRequest<Request>();
    // Редирект-гость (CUSTOMER) с accessToken: только чтение своего заказа.
    if (user && !required.includes(user.role)) {
      throw new AppError(ErrorCode.FORBIDDEN, `Роль ${user.role} не имеет доступа`, {
        path: req.path,
      });
    }
    if (!user) {
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Требуется авторизация');
    }
    return true;
  }
}