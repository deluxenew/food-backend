import { SetMetadata } from '@nestjs/common';

export const REQUIRE_FEATURE_KEY = 'auth:requiredFeature';

/** Минимальный план для роута: 'BASIC' | 'BUSINESS' | 'PREMIUM'. */
export const RequireFeature = (feature: string): ReturnType<typeof SetMetadata> =>
  SetMetadata(REQUIRE_FEATURE_KEY, feature);

/** Карта фич по планам (единый источник истины для PlanFeatureGuard). */
export const FEATURE_MIN_PLAN: Record<string, 'FREE' | 'BASIC' | 'BUSINESS' | 'PREMIUM'> = {
  menu: 'FREE',
  queue: 'BASIC',
  delivery: 'BUSINESS',
  ads: 'BUSINESS',
  analytics_extended: 'PREMIUM',
};

const PLAN_ORDER = ['FREE', 'BASIC', 'BUSINESS', 'PREMIUM'] as const;

export function planSatisfies(plan: string, feature: string): boolean {
  const min = FEATURE_MIN_PLAN[feature];
  if (!min) return true; // неизвестная фича — не ограничиваем
  return PLAN_ORDER.indexOf((PLAN_ORDER as readonly string[]).includes(plan) ? (plan as (typeof PLAN_ORDER)[number]) : 'FREE') >=
    PLAN_ORDER.indexOf(min);
}