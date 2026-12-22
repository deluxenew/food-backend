/**
 * Юнит: S9 — жёсткая верификация JwtAuthGuard (реальный JwtService).
 * Легитимный токен (iss/aud сверены) проходит; чужой issuer/audience,
 * другой алгоритм (HS512) и чужой секрет → UNAUTHORIZED (401).
 */
import { describe, expect, it } from 'vitest';
import { ExecutionContext } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import jwt from 'jsonwebtoken';
import { JwtAuthGuard } from './jwt-auth.guard';
import { AppError, ErrorCode } from '../errors/app-error';
import { requestContext } from '../context/request-context';
import { JWT_AUDIENCE, JWT_ISSUER, JWT_VERIFY_OPTIONS } from '../auth/jwt-options';

const SECRET = 'unit-test-secret-0123456789abcdef0123456789ab';
const PAYLOAD = { sub: 'user-1', role: 'MANAGER', tenantId: 'tenant-1', email: 'm@example.local' };

function guard(): JwtAuthGuard {
  const reflector = { getAllAndOverride: () => undefined } as never;
  return new JwtAuthGuard(reflector, new JwtService({ secret: SECRET }));
}

function contextFor(token: string | null): ExecutionContext {
  return {
    getHandler: () => function handler() {},
    getClass: () => class Controller {},
    switchToHttp: () => ({ getRequest: () => ({ headers: token ? { authorization: `Bearer ${token}` } : {} }) }),
  } as unknown as ExecutionContext;
}

function expectUnauthorized(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe(ErrorCode.UNAUTHORIZED);
    return;
  }
  throw new Error('Ожидался UNAUTHORIZED, но guard пропустил токен');
}

describe('JwtAuthGuard (S9)', () => {
  it('легитимный токен (iss/aud) → true, пользователь в requestContext', () => {
    const token = jwt.sign(PAYLOAD, SECRET, { issuer: JWT_ISSUER, audience: JWT_AUDIENCE });
    requestContext.run({ requestId: 'req-1' }, () => {
      expect(guard().canActivate(contextFor(token))).toBe(true);
      expect(requestContext.user()?.id).toBe('user-1');
    });
  });

  it('чужой issuer → UNAUTHORIZED', () => {
    const token = jwt.sign(PAYLOAD, SECRET, { issuer: 'evil-issuer', audience: JWT_AUDIENCE });
    expectUnauthorized(() => guard().canActivate(contextFor(token)));
  });

  it('чужой audience → UNAUTHORIZED', () => {
    const token = jwt.sign(PAYLOAD, SECRET, { issuer: JWT_ISSUER, audience: 'evil-audience' });
    expectUnauthorized(() => guard().canActivate(contextFor(token)));
  });

  it('токен без iss/aud (старый формат) → UNAUTHORIZED', () => {
    const token = jwt.sign(PAYLOAD, SECRET);
    expectUnauthorized(() => guard().canActivate(contextFor(token)));
  });

  it('алгоритм HS512 (alg-substitution) → UNAUTHORIZED', () => {
    const token = jwt.sign(PAYLOAD, SECRET, {
      algorithm: 'HS512',
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });
    expectUnauthorized(() => guard().canActivate(contextFor(token)));
  });

  it('чужой секрет → UNAUTHORIZED', () => {
    const token = jwt.sign(PAYLOAD, 'another-secret-0123456789abcdef0123456789', {
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });
    expectUnauthorized(() => guard().canActivate(contextFor(token)));
  });

  it('без токена → UNAUTHORIZED (и verify-опции зафиксированы: HS256)', () => {
    expectUnauthorized(() => guard().canActivate(contextFor(null)));
    expect(JWT_VERIFY_OPTIONS.algorithms).toEqual(['HS256']);
  });
});