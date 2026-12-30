import { Module } from '@nestjs/common';
import { UsersController } from './users.controller';
import { UsersTenantsRepository } from './users-tenants.repository';
import { UsersTenantsService } from './users-tenants.service';

/**
 * Профиль пользователя и его доступ к точкам.
 * Самодостаточный модуль: читает только public-схему через database-слой,
 * без кросс-модульных импортов (см. test/architecture/boundaries.spec.ts).
 */
@Module({
  controllers: [UsersController],
  providers: [UsersTenantsService, UsersTenantsRepository],
})
export class UsersModule {}
