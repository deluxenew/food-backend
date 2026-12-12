import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { requestContext, type RequestContextData } from '../context/request-context';

export const CurrentUser = createParamDecorator((_data: unknown, _ctx: ExecutionContext) => {
  return requestContext.user();
});

export const CurrentTenant = createParamDecorator((_data: unknown, _ctx: ExecutionContext) => {
  return requestContext.tenant();
});

export const CurrentRequestId = createParamDecorator((_data: unknown, _ctx: ExecutionContext) => {
  return requestContext.requestId();
});

export type { RequestContextData };