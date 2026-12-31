import { describe, expect, it } from 'vitest';
import { buildTableQrUrl, normalizeTableLabel } from './table-qr';

describe('table QR helpers', () => {
  it('normalizeTableLabel: трим и схлопывание пробелов', () => {
    expect(normalizeTableLabel('  Стол   12 ')).toBe('Стол 12');
  });

  it('buildTableQrUrl: собирает tenant и table токен', () => {
    const url = buildTableQrUrl('https://food.example.com/', 'demo-shaurma', 'tok-1');
    expect(url).toBe(
      'https://food.example.com/client/menu?tenant=demo-shaurma&table=tok-1',
    );
  });
});
