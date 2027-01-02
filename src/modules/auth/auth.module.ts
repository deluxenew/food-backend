import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import type { SignOptions } from 'jsonwebtoken';
import { configuration } from '../../config/configuration';
import { JWT_AUDIENCE, JWT_ISSUER } from '../../common/auth/jwt-options';
import { MailService } from '../../common/mail/mail.service';
import { StorageModule } from '../../common/storage/storage.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { AvatarUploadService } from './avatar-upload.service';
import { PasswordService } from './password.service';
import { PasswordResetService } from './password-reset.service';
import { TokensService } from './tokens.service';
import { UsersRepository } from './users.repository';
import { TenantsModule } from '../tenants/tenants.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { OtpService } from './otp.service';

@Module({
  imports: [
    JwtModule.registerAsync({
      useFactory: () => {
        const env = configuration();
        return {
          secret: env.JWT_ACCESS_SECRET,
          signOptions: {
            expiresIn: env.JWT_ACCESS_TTL as SignOptions['expiresIn'],
            // S9: iss/aud проставляются при sign — verify сверяет их жёстко.
            issuer: JWT_ISSUER,
            audience: JWT_AUDIENCE,
          },
        };
      },
    }),
    TenantsModule,
    NotificationsModule,
    StorageModule,
  ],
  controllers: [AuthController],
  providers: [AuthService, OtpService, PasswordService, PasswordResetService, TokensService, UsersRepository, AvatarUploadService, MailService],
  exports: [TokensService, PasswordService, UsersRepository],
})
export class AuthModule {}