import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import type { SignOptions } from 'jsonwebtoken';
import { configuration } from '../../config/configuration';
import { JWT_AUDIENCE, JWT_ISSUER } from '../../common/auth/jwt-options';
import { ConnectionRegistry } from './connection-registry';
import { OrderAccessService } from './order-access.service';
import { ClientGateway } from './client.gateway';
import { StaffGateway } from './staff.gateway';
import { PlatformGateway } from './platform.gateway';

@Module({
  imports: [
    JwtModule.register({
      global: true,
      secret: configuration().JWT_ACCESS_SECRET,
      signOptions: {
        expiresIn: configuration().JWT_ACCESS_TTL as SignOptions['expiresIn'],
        // S9: iss/aud при sign — гейтвеи верифицируют жёстко (JWT_VERIFY_OPTIONS).
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      },
    }),
  ],
  providers: [ConnectionRegistry, OrderAccessService, ClientGateway, StaffGateway, PlatformGateway],
  exports: [ConnectionRegistry, OrderAccessService, ClientGateway, StaffGateway, PlatformGateway],
})
export class RealtimeModule {}