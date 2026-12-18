/** Юнит: R1.4b — адресная книга (лимит 10, CRUD, защита от мусора). */
import { describe, expect, it } from 'vitest';
import { ADDRESS_MAX, addAddress, parseAddresses, removeAddress, updateAddress } from './addresses';
import type { AddressDto } from './dto/client-data.dto';

const dto = (label: string): AddressDto => ({ label, text: `${label} street` });

describe('addresses (R1.4b)', () => {
  it('parseAddresses отбрасывает мусор из jsonb', () => {
    expect(parseAddresses([{ id: 'a', label: 'Дом', text: 'ул. 1' }, null, { label: 'x' }])).toHaveLength(1);
    expect(parseAddresses(null)).toEqual([]);
  });

  it('addAddress генерирует id и enforce лимит 10', () => {
    let addresses = parseAddresses([]);
    for (let i = 0; i < ADDRESS_MAX; i++) addresses = addAddress(addresses, dto(`A${i}`));
    expect(addresses).toHaveLength(10);
    expect(addresses[0]!.id).toBeTruthy();
    expect(() => addAddress(addresses, dto('over'))).toThrowError(/Максимум 10/);
  });

  it('update/replace coord и remove', () => {
    const first = addAddress(parseAddresses([]), { ...dto('Дом'), lat: 55.75, lon: 37.55 })[0]!;
    const updated = updateAddress([first], first.id, dto('Работа'));
    expect(updated[0]).toMatchObject({ label: 'Работа', id: first.id });
    expect(updated[0]).not.toHaveProperty('lat');
    expect(removeAddress(updated, first.id)).toEqual([]);
    expect(() => removeAddress(updated, 'gone')).toThrowError(/не найден/);
    expect(() => updateAddress(updated, 'gone', dto('X'))).toThrowError(/не найден/);
  });
});
