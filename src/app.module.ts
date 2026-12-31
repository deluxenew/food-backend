import { MiddlewareConsumer, Module, NestModule, type OnApplicationShutdown } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';

import { pool } from './database/connection';
import { closeRedis } from './database/redis';
import { closeQueues } from './jobs/queues';
import { RequestIdMiddleware } from './common/middleware/request-id.middleware';
import { TenantResolutionMiddleware } from './common/middleware/tenant-resolution.middleware';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { TenantMembershipGuard } from './common/guards/tenant-membership.guard';
import { PlanFeatureGuard } from './common/guards/plan-feature.guard';
import { RedisThrottlerStorage } from './common/throttler/redis-throttler.storage';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { TimeoutInterceptor } from './common/interceptors/timeout.interceptor';
import { AuditInterceptor } from './common/interceptors/audit.interceptor';
import { IdempotencyInterceptor } from './common/interceptors/idempotency.interceptor';
import { EnvelopeInterceptor } from './common/interceptors/envelope.interceptor';

import { AuthModule } from './modules/auth/auth.module';
import { TenantsModule } from './modules/tenants/tenants.module';
import { MenuModule } from './modules/menu/menu.module';
import { OrdersModule } from './modules/orders/orders.module';
import { QueueModule } from './modules/queue/queue.module';
import { DeliveryModule } from './modules/delivery/delivery.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { AdsModule } from './modules/ads/ads.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { RealtimeModule } from './modules/realtime/realtime.module';
import { OutboxModule } from './modules/outbox/outbox.module';
import { StaffModule } from './modules/staff/staff.module';
import { UsersModule } from './modules/users/users.module';
import { ClientDataModule } from './modules/client-data/client-data.module';
import { LoyaltyModule } from './modules/loyalty/loyalty.module';
import { PromotionsModule } from './modules/promotions/promotions.module';
import { ReviewsModule } from './modules/reviews/reviews.module';
import { TablesModule } from './modules/tables/tables.module';
import { GeoModule } from './modules/geo/geo.module';
import { FilesModule } from './modules/files/files.module';

@Module({
  imports: [
    ThrottlerModule.forRoot({
      // Дефолт: 300 запросов в минуту на IP. Админ-SPA делает fan-out reload'ов
      // (N деталей товаров на каждую мутацию меню) — 100/мин обрывали CRUD
      // 429-ками при плотной работе; 300/мин покрывает ~25 мутаций/мин.
      // Контроллеры могут переопределять лимит через @Throttle
      // (пример: PATCH /auth/me — 10/мин, B1).
      throttlers: [{ ttl: 60, limit: 300 }],
      storage: new RedisThrottlerStorage(),
    }),
    AuthModule,
    TenantsModule,
    MenuModule,
    OrdersModule,
    QueueModule,
    DeliveryModule,
    PaymentsModule,
    AdsModule,
    NotificationsModule,
    AnalyticsModule,
    RealtimeModule,
    OutboxModule,
    StaffModule,
    UsersModule,
    ClientDataModule,
    LoyaltyModule,
    PromotionsModule,
    ReviewsModule,
    TablesModule,
    GeoModule,
    FilesModule,
  ],
  providers: [
    // Порядок guard-chain: throttler → JWT → roles → tenant-membership → plan-фичи.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_GUARD, useClass: TenantMembershipGuard },
    { provide: APP_GUARD, useClass: PlanFeatureGuard },

    // Порядок interceptor-chain: timeout → audit → idempotency → envelope.
    { provide: APP_INTERCEPTOR, useClass: TimeoutInterceptor },
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
    { provide: APP_INTERCEPTOR, useClass: EnvelopeInterceptor },

    { provide: APP_FILTER, useClass: GlobalExceptionFilter },
  ],
})
export class AppModule implements NestModule, OnApplicationShutdown {
  configure(consumer: MiddlewareConsumer): void {
    // RequestId — первым (нужен логгерам и ответу), затем резолв тенанта.
    consumer.apply(RequestIdMiddleware, TenantResolutionMiddleware).forRoutes('*');
  }

  /** Graceful shutdown: закрыть пул, Redis и очереди BullMQ. */
  async onApplicationShutdown(): Promise<void> {
    await closeQueues();
    await closeRedis();
    await pool.end();
  }
}