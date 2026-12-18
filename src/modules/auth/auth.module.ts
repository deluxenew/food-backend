import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import type { SignOptions } from 'jsonwebtoken';
import { configuration } from '../../config/configuration';
import { MailService } from '../../common/mail/mail.service';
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
          signOptions: { expiresIn: env.JWT_ACCESS_TTL as SignOptions['expiresIn'] },
        };
      },
    }),
    TenantsModule,
    NotificationsModule,
  ],
  controllers: [AuthController],
  providers: [AuthService, OtpService, PasswordService, PasswordResetService, TokensService, UsersRepository, AvatarUploadService, MailService],
  exports: [TokensService, PasswordService],
})
export class AuthModule {}