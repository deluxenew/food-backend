/**
 * Юнит: S7 — creativeCreateSchema: imageUrl/ctaUrl только http/https.
 * javascript:/data:/vbscript: — stored XSS-векторы в href на витрине.
 */
import { describe, expect, it } from 'vitest';
import { creativeCreateSchema } from './ads.dto';

function creative(payload: Record<string, unknown>): ReturnType<typeof creativeCreateSchema.safeParse> {
  return creativeCreateSchema.safeParse({ title: 'Тест', ...payload });
}

describe('creativeCreateSchema — S7 external URLs', () => {
  it('http/https проходят', () => {
    expect(creative({ ctaUrl: 'https://example.com/promo' }).success).toBe(true);
    expect(creative({ imageUrl: 'http://cdn.example.com/img.png' }).success).toBe(true);
  });

  it('javascript: отклоняется (ctaUrl и imageUrl)', () => {
    expect(creative({ ctaUrl: 'javascript:alert(1)' }).success).toBe(false);
    expect(creative({ imageUrl: 'javascript:alert(1)' }).success).toBe(false);
    expect(creative({ ctaUrl: 'JaVaScRiPt:alert(1)' }).success).toBe(false);
    expect(creative({ ctaUrl: 'javascript:alert(document.domain)' }).success).toBe(false);
  });

  it('data:/vbscript:/file: отклоняются', () => {
    expect(creative({ ctaUrl: 'data:text/html,<script>alert(1)</script>' }).success).toBe(false);
    expect(creative({ imageUrl: 'data:image/svg+xml,<svg onload="alert(1)">' }).success).toBe(false);
    expect(creative({ ctaUrl: 'vbscript:msgbox(1)' }).success).toBe(false);
    expect(creative({ ctaUrl: 'file:///etc/passwd' }).success).toBe(false);
  });

  it('relative-URL отклоняются (zod url() требует absolute)', () => {
    expect(creative({ ctaUrl: '/promo' }).success).toBe(false);
    expect(creative({ ctaUrl: 'example.com/promo' }).success).toBe(false);
  });

  it('null/undefined — допустимы (nullable().optional())', () => {
    expect(creative({ ctaUrl: null, imageUrl: null }).success).toBe(true);
    expect(creative({}).success).toBe(true);
  });
});