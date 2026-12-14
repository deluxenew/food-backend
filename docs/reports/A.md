# A (P0) — захват аккаунта через `customer-entry`: выдача JWT по одному знанию телефона закрыта

Коммит: `1e6ace5`.

## Суть
`POST /auth/customer-entry` выдавал пару токенов **на любой телефон** — зная только
номер жертвы, атакующий получал JWT её аккаунта (пароль обходился полностью) и мог
подменять email карточки клиента (email — доказательство владения заказами в realtime).
Закрыты три вектора: выдача токена (A1), подмена карточки (A2), email-proof realtime
(A3). Известное ограничение phone squatting документировано (A4, без реализации).

## Изменения (файлы)
- `src/modules/auth/auth.service.ts` — **A1**: `customerEntry` реорганизован:
  существующий пользователь → throw **до** любых мутаций (карточка не трогается,
  `lastLoginAt` не обновляется, токены не выдаются):
  - `passwordHash != null` → `401 UNAUTHORIZED` «Телефон зарегистрирован —
    используйте вход с паролем»;
  - guest (`passwordHash == null`) → `409 CONFLICT` «Телефон уже используется —
    войдите с паролем или восстановите доступ».
  Проверки тенанта/isActive не изменены; путь создания нового гостя сохранён.
  `toAuthUser` дополнен `passwordHash` (structurally совместим с UserRow в rotate).
- `src/modules/auth/customer-card.ts` — **A2**: upsert переведён на `COALESCE`
  (`sql`-шаблон drizzle в `onConflictDoUpdate`): заполняются только ПУСТЫЕ
  `name`/`email`, существующие не затираются ничем (включая `email = null`);
  append-only комментарий добавлен.
- `src/modules/auth/tokens.service.ts` — **A3**: `AuthUser.passwordHash`
  (обязательное поле); claim `emailVerified` в access-JWT (`passwordHash != null`
  при выдаче).
- `src/common/decorators/public.decorator.ts` — `JwtPayloadShape.emailVerified?`.
- `src/modules/realtime/realtime.gateway.ts` — `AuthenticatedContext.emailVerified`.
- `src/modules/realtime/{client,staff,platform}.gateway.ts` — заполнение
  `emailVerified` при handshake; client передаёт его в `OrderAccessProof`.
- `src/modules/realtime/order-access.service.ts` — email-ветка proof срабатывает
  только при `proof.emailVerified === true`.
- `docs/security.md` — секция «Гостевой вход: защита от захвата аккаунта (A1/A2)»;
  claim `emailVerified` в JWT-секции; **A4**: «Известные ограничения» — нет OTP,
  возможен phone squatting свободного телефона, ущерб ограничен блокировкой
  регистрации жертвы (доступа к её заказам не даёт: email-proof требует пароль,
  карточка append-only, заказ защищён orderToken).
- `docs/api-contract.md` — customer-entry: 401/409-семантика, токены не выдаются,
  карточка append-only (секция авторизации + строка таблицы auth).
- `docs/realtime.md` — ownership bullet, строка `order:subscribe`, JWT-only
  сниппет: email-proof только для парольных аккаунтов (A3); старые токены без
  claim → proof выключен до перелогина (ожидаемое поведение).

## Миграции
Не потребовались (claim — часть JWT-пейлоада; схемы не меняются).

## Тесты и прогоны
- `test/e2e/customer-entry.e2e-spec.ts` (новый, 5 тестов):
  T1 register→entry 401, токена нет; T2 гость→entry 201, повторный entry 409,
  карточка не тронута; T3 email карточки не подменяется (остался email A);
  T4 email гостя null остаётся null; T5 (в плане «COALESCE-юнит») — прямой вызов
  `upsertCustomerCard`: существующие поля не затираются, пустое поле заполняется.
- `test/e2e/realtime-isolation.e2e-spec.ts` — **T8**: passwordless-гость
  (customerEntry) по email-proof НЕ подписывается на свой заказ
  (`{ok:false, code:'FORBIDDEN'}`); контроль с `orderToken` — `{ok:true}`.
- гейты: lint (0 ошибок, 2 прежних warning) / typecheck / build / unit 105/105;
  e2e после A: customer-entry 5/5, realtime-isolation 8/8 (T7 не регрессит —
  парольные токены получают claim и email-proof работает).

## Осознанные отклонения
- **Повторный гостевой entry теперь 409** вместо тихого re-issue токенов —
  это и есть фикс (выдача JWT по знанию телефона без пароля). Задокументировано
  в api-contract.md.
- Т5 COALESCE сделан e2e-прямым вызовом хелпера, а не юнит-тестом: входные пути
  теперь throw до upsert, а boundaries.spec сканирует только src/** — e2e-вызов
  через `withTenantTx` законен и проверяет реальную SQL-семантику.
- Старые access-JWT без `emailVerified` → proof выключен до перелогина —
  ожидаемое поведение, задокументировано в security.md/realtime.md.