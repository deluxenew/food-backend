/**
 * setupFiles e2e: после каждого тест-файла удаляет e2e-аккаунты (users + карточки
 * демо-тенанта). E2E гоняются против dev-БД (общей с живым бэкендом): спеки
 * регистрируют клиентов/гостей и создают гостевые заказы каждый прогон, и без
 * очистки БД раздувается между прогонами (тысячи users/карточек), а позиционные
 * ассерты (platform-users T1) начинают краснеть.
 *
 * Источники мусора (все — тестовые данные, реальные/сид используют .local-домены):
 *  - users с тестовыми email: @example.com (большинство спек), @probe.local
 *    (password-reset), @e2e.invalid.test (tenant-register-throttle), @ate.io
 *    (email-normalization T4), @example.local (легаси-спеки), mixed-*@demo.local
 *    (email-normalization T1-T3);
 *  - OTP/Telegram-гости: users без email (email IS NULL, роль CUSTOMER) — пароль
 *    может быть установлен гостем (pw-set), поэтому не фильтруем по password_hash;
 *  - карточки демо-тенанта: по телефону тест-аккаунта (регистрации/OTP — у OTP-
 *    карточек email может быть NULL), по тестовому email (карточки без аккаунтов:
 *    upsertCustomerCard в customer-entry T5, sync email в email-normalization T4)
 *    и осиротевшие карточки гостевых заказов (orders.service вставляет карточку по
 *    customerPhone; имя по умолчанию «Гость», аккаунта нет).
 *
 * FK: orders.customer_id → customers(id) БЕЗ ON DELETE (tenant/000_init.sql,
 * NO ACTION) — перед удалением карточек заказы отвязываются (customer_id = NULL;
 * сами заказы остаются: гостевой трекинг через customer_access_token_hash,
 * накопление заказов — отдельная задача). customer_favorites/loyalty_accounts/
 * loyalty_transactions каскадны от customers; refresh/password-reset/telegram-
 * токены каскадны от users; staff_invites.invited_by/platform-settings.updated_by —
 * SET NULL; audit_logs.userId — обычный uuid без FK. Best-effort: ошибка очистки
 * не роняет прогон (но видна в логе). Сид идемпотентен и .local-домены не трогает.
 */
import 'dotenv/config';
import { afterAll } from 'vitest';
import { Client } from 'pg';

// Тестовые email-аккаунты: реальные данные используют .local-домены (сид и живые
// аккаунты), e2e — только эти домены/префиксы.
const TEST_EMAIL_FILTER =
  `email LIKE '%@example.com' OR email LIKE '%@probe.local' OR email LIKE '%@e2e.invalid.test' ` +
  `OR email LIKE '%@ate.io' OR email LIKE '%@example.local' OR email LIKE 'mixed-%@demo.local' ` +
  `OR (email IS NULL AND role = 'CUSTOMER')`;

// Карточки на удаление: по телефону тест-аккаунта (телефон связывает карточку с
// аккаунтом, в т.ч. после PATCH /auth/me), по тестовому email (карточки без
// аккаунта public.users), осиротевшие карточки гостей (имя по умолчанию «Гость»
// или тестовое «Гость E2E» из profile-update, телефон ни у одного аккаунта —
// гость сменил телефон через PATCH /auth/me, phone-правило его не видит).
const CARDS_TO_DELETE =
  `EXISTS (SELECT 1 FROM public.users u WHERE u.phone = k.phone AND (${TEST_EMAIL_FILTER})) ` +
  `OR k.email LIKE '%@example.com' OR k.email LIKE '%@probe.local' OR k.email LIKE '%@e2e.invalid.test' ` +
  `OR k.email LIKE '%@ate.io' OR k.email LIKE '%@example.local' ` +
  `OR (k.name LIKE 'Гость%' AND NOT EXISTS (SELECT 1 FROM public.users u2 WHERE u2.phone = k.phone))`;

afterAll(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) return; // нет инфраструктуры — очистка неприменима
  const client = new Client({ connectionString: url });
  try {
    await client.connect();
    // Заказы первым: orders.customer_id NO ACTION — иначе DELETE карточек падает.
    await client.query(
      `UPDATE tenant_demo_shaurma.orders SET customer_id = NULL ` +
        `WHERE customer_id IN (SELECT k.id FROM tenant_demo_shaurma.customers k WHERE ${CARDS_TO_DELETE})`,
    );
    await client.query(`DELETE FROM tenant_demo_shaurma.customers k WHERE ${CARDS_TO_DELETE}`);
    await client.query(`DELETE FROM public.users WHERE ${TEST_EMAIL_FILTER}`);
  } catch (err) {
    // Best-effort: лишние аккаунты в dev-БД не ломают идемпотентный seed.
    // eslint-disable-next-line no-console -- тест-инфра: сбой очистки обязан быть виден в логе прогона.
    console.warn('[e2e-cleanup] очистка не завершена:', err instanceof Error ? err.message : err);
  } finally {
    await client.end().catch(() => {});
  }
});