import { Module } from '@nestjs/common';
import { StaffController } from './staff.controller';
import { PlatformUsersController } from './platform-users.controller';
import { StaffService } from './staff.service';
import { PlatformUsersService } from './platform-users.service';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [AuthModule],
  controllers: [StaffController, PlatformUsersController],
  providers: [StaffService, PlatformUsersService],
  exports: [StaffService],
})
export class StaffModule {}