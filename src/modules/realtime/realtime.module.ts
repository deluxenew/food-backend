import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import type { SignOptions } from 'jsonwebtoken';
import { configuration } from '../../config/configuration';
import { ConnectionRegistry } from './connection-registry';
import { ClientGateway } from './client.gateway';
import { StaffGateway } from './staff.gateway';
import { PlatformGateway } from './platform.gateway';

@Module({
  imports: [
    JwtModule.register({
      global: true,
      secret: configuration().JWT_ACCESS_SECRET,
      signOptions: { expiresIn: configuration().JWT_ACCESS_TTL as SignOptions['expiresIn'] },
    }),
  ],
  providers: [ConnectionRegistry, ClientGateway, StaffGateway, PlatformGateway],
  exports: [ConnectionRegistry, ClientGateway, StaffGateway, PlatformGateway],
})
export class RealtimeModule {}