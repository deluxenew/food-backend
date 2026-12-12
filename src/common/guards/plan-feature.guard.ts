import { Injectable, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppError, ErrorCode } from '../errors/app-error';
import { requestContext } from '../context/request-context';
import { REQUIRE_FEATURE_KEY, planSatisfies, FEATURE_MIN_PLAN } from '../decorators/require-feature.decorator';

@Injectable()
export class PlanFeatureGuard {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const feature = this.reflector.getAllAndOverride<string>(REQUIRE_FEATURE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!feature) return true;

    const tenant = requestContext.tenant();
    if (!tenant) return true; // платформенные роуты не ограничены планами

    if (!planSatisfies(tenant.plan, feature)) {
      throw new AppError(
        ErrorCode.PLAN_FEATURE_REQUIRED,
        `Фича "${feature}" доступна на плане ${FEATURE_MIN_PLAN[feature]} и выше`,
        { feature, requiredPlan: FEATURE_MIN_PLAN[feature], currentPlan: tenant.plan },
      );
    }
    return true;
  }
}