/**
 * K1 «Ответственная доставка»: DTO саморегистрации курьера, рабочей зоны,
 * готовности и решений владельца по допуску. Валидация — только zod (zodPipe).
 */
import { z } from 'zod';
import { emailField } from '../../../common/dto/email';

export const COURIER_TRANSPORT_TYPES = ['FOOT', 'BICYCLE', 'CAR'] as const;
export const COURIER_APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'BLOCKED'] as const;

/**
 * Публичная саморегистрация курьера. agreementVersion обязан быть ровно 'v1'
 * (фиксация версии оферты): отсутствие/иная версия → 422.
 */
export const courierRegisterSchema = z.object({
  email: emailField,
  password: z.string().min(8, 'Пароль минимум 8 символов').max(128),
  name: z.string().trim().min(1, 'Укажите имя').max(200),
  // Нормализация телефона (скобки/дефисы/пробелы) — в сервисе, как в auth.
  phone: z.string().min(5, 'Укажите телефон').max(32),
  transportType: z.enum(COURIER_TRANSPORT_TYPES).default('FOOT'),
  agreementVersion: z.literal('v1', { message: 'Необходимо принять оферту версии v1' }),
});

export type CourierRegisterDto = z.infer<typeof courierRegisterSchema>;

/** GeoJSON Polygon рабочей зоны (глубокая гео-валидация — в work-zone.ts). */
export const courierZoneSchema = z.object({
  zone: z.object({
    type: z.literal('Polygon'),
    coordinates: z.array(z.array(z.array(z.number()))),
  }),
});

export type CourierZoneDto = z.infer<typeof courierZoneSchema>;

/** Переключатель готовности; координаты опциональны (для K2 presence). */
export const courierReadySchema = z.object({
  ready: z.boolean(),
  lat: z.number().min(-90).max(90).optional(),
  lon: z.number().min(-180).max(180).optional(),
});

export type CourierReadyDto = z.infer<typeof courierReadySchema>;

/**
 * Решение без обязательной причины: approve / unblock. .default({}) позволяет
 * POST без тела (zodPipe иначе получил бы undefined и выдал 422).
 */
export const courierDecisionSchema = z
  .object({
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .default({});

/** Решение с обязательной причиной: reject / block. */
export const courierReasonDecisionSchema = z.object({
  reason: z.string().trim().min(1, 'Укажите причину решения').max(500),
});

export type CourierDecisionDto = z.infer<typeof courierDecisionSchema>;
export type CourierReasonDecisionDto = z.infer<typeof courierReasonDecisionSchema>;

/** Фильтр списка курьеров по статусу допуска (?approval=PENDING…). */
export const courierListQuerySchema = z.object({
  approval: z.enum(COURIER_APPROVAL_STATUSES).optional(),
});

export type CourierListQueryDto = z.infer<typeof courierListQuerySchema>;
