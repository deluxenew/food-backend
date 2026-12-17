/**
 * Карточка клиента в тенантовой схеме (customers). Файл НЕ импортирует
 * соединение — только withTenantTx (арх-правило 5, boundaries.spec.ts):
 * auth.service работает с public-таблицами, тенантовые upsert'ы вынесены сюда.
 *
 * A2 (P0): карточка — APPEND-ONLY по имени/email. При конфликте
 * (tenantId, phone) существующие поля НЕ перезаписываются: COALESCE-заполнение
 * только ПУСТЫХ полей. Иначе customerEntry/customerRegister с чужим именем/
 * email подменяли бы данные карточки жертвы (email карточки — доказательство
 * владения заказами в realtime, L2/A3).
 *
 * B2: ЯВНОЕ редактирование профиля (PATCH /auth/me) — ЕДИНСТВЕННЫЙ легальный
 * путь перезаписи полей карточки (name/email/phone). Заказный поток
 * (customerEntry/customerRegister) остаётся append-only (A2). Синхронизация
 * выполняется в той же транзакции, что и обновление public.users (атомарность):
 * функции ниже работают на переданном TenantTx и connections не создают.
 */
import { and, eq, sql } from 'drizzle-orm';
import { withTenantTx, type TenantTx } from '../../database/with-tenant-tx';
import { customers } from '../../database/schema/tenant/customers';
import { AppError, ErrorCode } from '../../common/errors/app-error';

/** Upsert карточки клиента по связке tenant+phone (существующие поля не затираются). */
export async function upsertCustomerCard(
  tenantId: string,
  data: { name: string; phone: string; email: string | null },
): Promise<void> {
  await withTenantTx(tenantId, async (tx) => {
    await tx
      .insert(customers)
      .values({ tenantId, name: data.name, phone: data.phone, email: data.email })
      .onConflictDoUpdate({
        target: [customers.tenantId, customers.phone],
        // COALESCE(существующее, новое): заполняются ТОЛЬКО пустые поля;
        // существующее имя/email не затираются ничем (включая dto.email = null).
        set: {
          name: sql`COALESCE(${customers.name}, ${data.name})`,
          email: sql`COALESCE(${customers.email}, ${data.email})`,
          updatedAt: new Date(),
        },
      });
  });
}

/**
 * B2: проверка доступности телефона для карточки клиента в тенанте.
 * Вызывается ДО любых мутаций в той же транзакции, что и обновление
 * public.users: если карточка с новым phone уже существует → 409 CONFLICT
 * (details.field='phone'), и Rollback отменяет всё (атомарность).
 */
export async function assertCustomerCardPhoneFree(
  tx: TenantTx,
  tenantId: string,
  phone: string,
): Promise<void> {
  const [existing] = await tx
    .select({ id: customers.id })
    .from(customers)
    .where(and(eq(customers.tenantId, tenantId), eq(customers.phone, phone)))
    .limit(1);
  if (existing) {
    throw new AppError(ErrorCode.CONFLICT, 'Телефон уже используется другой карточкой клиента', {
      field: 'phone',
    });
  }
}

/**
 * B2: синхронизация карточки клиента при явном редактировании профиля
 * (PATCH /auth/me). Вызывается ВНУТРИ той же транзакции, что и обновление
 * public.users (атомарность). Карточка ищется по (tenantId, СТАРЫЙ телефон):
 *  - карточки нет (легаси) → создать с нулевыми счётчиками (дефолты схемы);
 *  - карточка есть → перенести на новый phone и перезаписать name/email.
 * Счётчики ordersCount/totalSpentKopecks/lastOrderAt/addresses НЕ трогаются
 * (история заказов сохраняется при переносе).
 */
export async function syncCustomerCardInTx(
  tx: TenantTx,
  tenantId: string,
  data: { oldPhone: string; name: string; email: string | null; phone: string },
): Promise<void> {
  const [existing] = await tx
    .select({ id: customers.id })
    .from(customers)
    .where(and(eq(customers.tenantId, tenantId), eq(customers.phone, data.oldPhone)))
    .limit(1);

  if (!existing) {
    // Легаси: карточки нет — создать с дефолтовыми (нулевыми) счётчиками.
    await tx.insert(customers).values({ tenantId, name: data.name, phone: data.phone, email: data.email });
    return;
  }

  // Перенос карточки на новый phone + актуальные name/email. Счётчики не в SET —
  // сохраняются как есть; orders.s customerId ссылается на тот же id строки.
  await tx
    .update(customers)
    .set({ phone: data.phone, name: data.name, email: data.email, updatedAt: new Date() })
    .where(and(eq(customers.tenantId, tenantId), eq(customers.id, existing.id)));
}