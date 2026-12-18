/** Чистые хелперы адресной книги (R1.4b): ≤10 адресов, владельца проверяет сервис. */
import { randomUUID } from 'node:crypto';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import type { AddressDto } from './dto/client-data.dto';

export interface Address {
  id: string;
  label: string;
  text: string;
  lat?: number;
  lon?: number;
}

export const ADDRESS_MAX = 10;

/** Адреса из jsonb customers.addresses — защита от мусорных данных. */
export function parseAddresses(raw: unknown): Address[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is Address => {
    if (!item || typeof item !== 'object') return false;
    const entry = item as Record<string, unknown>;
    return (
      typeof entry.id === 'string' &&
      typeof entry.label === 'string' &&
      typeof entry.text === 'string'
    );
  });
}

export function assertAddressLimit(addresses: readonly Address[]): void {
  if (addresses.length >= ADDRESS_MAX) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, `Максимум ${ADDRESS_MAX} адресов`);
  }
}

/** Добавить адрес: id генерируется сервером (не доверяем клиенту). */
export function addAddress(addresses: readonly Address[], dto: AddressDto): Address[] {
  assertAddressLimit(addresses);
  const created: Address = {
    id: randomUUID(),
    label: dto.label.trim(),
    text: dto.text.trim(),
    ...(typeof dto.lat === 'number' ? { lat: dto.lat } : {}),
    ...(typeof dto.lon === 'number' ? { lon: dto.lon } : {}),
  };
  return [...addresses, created];
}

/** Обновить адрес по id; неизвестный id → NOT_FOUND. */
export function updateAddress(addresses: readonly Address[], id: string, dto: AddressDto): Address[] {
  const index = addresses.findIndex((address) => address.id === id);
  if (index < 0) throw new AppError(ErrorCode.NOT_FOUND, 'Адрес не найден');
  const updated: Address = {
    ...addresses[index]!,
    label: dto.label.trim(),
    text: dto.text.trim(),
    ...(typeof dto.lat === 'number' ? { lat: dto.lat } : { lat: undefined }),
    ...(typeof dto.lon === 'number' ? { lon: dto.lon } : { lon: undefined }),
  };
  // Чистая функция: убираем undefined-ключи (jsonb не должен их хранить).
  const clean = Object.fromEntries(Object.entries(updated).filter(([, value]) => value !== undefined)) as Address;
  return addresses.map((address, i) => (i === index ? clean : address));
}

export function removeAddress(addresses: readonly Address[], id: string): Address[] {
  const next = addresses.filter((address) => address.id !== id);
  if (next.length === addresses.length) throw new AppError(ErrorCode.NOT_FOUND, 'Адрес не найден');
  return next;
}
