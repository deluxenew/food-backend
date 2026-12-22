import type { Algorithm, VerifyOptions } from 'jsonwebtoken';

/**
 * S9: единый источник JWT-параметров верификации (JwtAuthGuard + 3 realtime-гейтвея).
 * - algorithms: только HS256 (алгоритм не negotiate'ится — защита от alg-substitution);
 * - issuer/audience: токен чужого issuera/audience не принимается.
 * Sign-опции (issuer/audience) проставляются в JwtModule (auth + realtime).
 */
export const JWT_ISSUER = 'shawarma-platform-api';
export const JWT_AUDIENCE = 'shawarma-platform-client';
export const JWT_ALGORITHMS: Algorithm[] = ['HS256'];

export const JWT_VERIFY_OPTIONS: VerifyOptions = {
  algorithms: JWT_ALGORITHMS,
  issuer: JWT_ISSUER,
  audience: JWT_AUDIENCE,
};