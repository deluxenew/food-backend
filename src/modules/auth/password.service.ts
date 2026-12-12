import { Injectable } from '@nestjs/common';
import { hashPassword, verifyPassword } from '../../common/security/password';

/** DI-обёртка над чистыми scrypt-функциями (см. common/security/password). */
@Injectable()
export class PasswordService {
  hash(password: string): Promise<string> {
    return hashPassword(password);
  }

  verify(password: string, stored: string): Promise<boolean> {
    return verifyPassword(password, stored);
  }
}