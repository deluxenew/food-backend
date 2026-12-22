import { describe, expect, it } from 'vitest';
import {
  customerRegisterSchema,
  loginSchema,
  otpVerifySchema,
  passwordRequestSchema,
  profileUpdateSchema,
  registerSchema,
} from './auth.dto';

/**
 * S12: все email-поля auth-DTO нормализуются (trim + lowercase),
 * email-идентификаторы — тоже; телефонные поля не трогаются.
 */
describe('auth DTO email-нормализация (S12)', () => {
  it('loginSchema: email lowercase', () => {
    const v = loginSchema.parse({ email: 'Owner@Demo.LOCAL', password: 'x' });
    expect(v.email).toBe('owner@demo.local');
  });

  it('registerSchema: email lowercase', () => {
    const v = registerSchema.parse({
      email: 'New@Owner.Com',
      password: 'Secret123!',
      name: 'Имя',
      tenant: { name: 'Точка', slug: 'test-slug' },
    });
    expect(v.email).toBe('new@owner.com');
  });

  it('customerRegisterSchema: email lowercase', () => {
    const v = customerRegisterSchema.parse({
      name: 'Клиент',
      email: 'MixedCase@Store.BU',
      phone: '+79001234567',
      password: 'Secret123!',
    });
    expect(v.email).toBe('mixedcase@store.bu');
  });

  it('profileUpdateSchema: email lowercase', () => {
    const v = profileUpdateSchema.parse({ email: 'UpD@AtE.io' });
    expect(v.email).toBe('upd@ate.io');
  });

  it('passwordRequestSchema: email-идентификатор lowercase, телефон как есть', () => {
    expect(passwordRequestSchema.parse({ identifier: ' Someone@Mail.COM ' }).identifier).toBe('someone@mail.com');
    expect(passwordRequestSchema.parse({ identifier: '+79001234567' }).identifier).toBe('+79001234567');
  });

  it('otpVerifySchema: identifier и email нормализуются', () => {
    const v = otpVerifySchema.parse({ identifier: 'Guest@Mail.COM', code: '123456', email: 'Hint@Mail.com' });
    expect(v.identifier).toBe('guest@mail.com');
    expect(v.email).toBe('hint@mail.com');
  });
});