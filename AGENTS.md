# Инструкции агента (opencode)

Ты — исполнитель в мульти-тенантной SaaS для точек общепита. Проект состоит из
ПЯТИ репозиториев: `food-backend` (этот — NestJS 11 API), `food` (Nuxt 4
веб-фронтенд), `food-app` (Flutter-клиент: windows/android/ios/web),
`food-architecture` (Nuxt 4 карта сущностей БД, `public/data-model.json`),
`food-root` (сквозные правила и скрипты запуска). Работай ТОЛЬКО в текущем
репозитории; сквозное правило «фича во все части» — корневой `../AGENTS.md`.

## Стек и контракты

- food: Nuxt 4 (`srcDir app`), Vue 3, TS strict, Pinia, Tailwind 4, свой UI-кит
  (`app/components/ui`), mock-слой `app/services/mock` (`NUXT_PUBLIC_ENABLE_MOCKS=true` по
  умолчанию), API `app/services/api/{http,cookies,mappers,backend-types}.ts` + endpoints,
  типы `app/types/domains`, Vitest `tests/unit`, Playwright `tests/e2e` (mock, офлайн).
- food-backend: NestJS 11, zod v4 — единственный источник DTO (`zodPipe`), drizzle+pg
  schema-per-tenant, SQL-runner `src/database/migrations/{public,tenant}`, `withTenantTx`,
  scrypt, JWT + refresh-семьи, throttler Redis, pino, аудит, outbox, BullMQ, socket.io.
- Конверт `{data}`; ошибки `{error:{code,message,details,requestId}}`: 422/401/403/409/429.
- Деньги: копейки bigint; публичный API — строки `"250.00"`; admin-CRUD — копейки числом.
- Docs: `docs/{api-contract,frontend-contract-sync,security,multi-tenancy,realtime,deployment}.md`.

## Утверждённые решения

1) Уведомления/OTP — Telegram-бот + email-код. SMS не используем (платно).
2) Лояльность — баллы «1 балл = 1 ₽», настраиваемый % начисления и лимит списания.
3) Курьер — PWA на браузерной геолокации, без нативного приложения.
4) Биллинг — mock-провайдер с полным жизненным циклом; реальный — только интерфейс.

Бесплатный стек: Leaflet+OSM, Photon/Nominatim, grammY, sharp, resvg, k6, Prometheus/Grafana.

## Кросс-репо волна и контракты

- Любое изменение backend-контракта (эндпоинт, DTO, поле, ошибка) в той же
  волне зеркалится во `food` (endpoint + типы + mock-слой + e2e в mock) и
  `food-app` (repository + DI-провайдер + модель `fromJson` + тесты).
  Аддитивно; конверт `{data}` и формат ошибок не менять.
- Изменение схемы backend (сущность, поле, FK) ⇒ в той же волне регенерировать
  `architecture/public/data-model.json` (`cd architecture && npm run model`) и
  закоммитить в `food-architecture`; JSON руками не редактировать.
- Контракт ролевых домов: backend — `src/modules/auth/role-home-contract.spec.ts`
  (enum `user_role` ↔ канонические зоны); зеркала — frontend
  `app/utils/role-home-contract.ts` и app `lib/src/router/smart_home.dart`
  (`roleHomeRoute`). Изменение таблицы домов — одновременно во все три клиента
  и в корневой `../AGENTS.md`. Backend post-login redirect НЕ выдаёт.
- Flutter-клиент — `food-app` (Flutter 3.41.x, Riverpod, go_router, dio);
  UI-тексты на русском через `AppLocalizations` (ARB + `flutter gen-l10n`).

## Жёсткие правила

1. Перед началом: `git status` + `git log -5`; предыдущая задача завершена и закоммичена.
   Не откатывай чужие незакоммиченные изменения.
2. Только объём текущей задачи. Никакого scope creep.
3. ГЕЙТЫ food: `npm run lint && npm run typecheck && npm test && npm run build && npm run test:e2e`.
   ГЕЙТЫ food-backend: lint, typecheck, unit, arch (+e2e при инфраструктуре).
   После push — дождаться GitHub Actions и приложить ссылку на ЗЕЛЁНЫЙ прогон.
   Красный CI = задача НЕ закрыта.
4. TS strict без `any`/`ts-ignore`; ESLint/Prettier зелёные; существующие тесты и `data-testid`
   не ломать.
5. Backend: валидация только zod через `zodPipe`; миграции идемпотентны, по конвенции runner.
6. Frontend: любое изменение API зеркаль в mock (e2e живут в mock без backend и внешних сетей).
7. Зависимости только бесплатные open-source; lock-файл коммитить. Секреты не коммитить.
8. UI-тексты на русском; стили — существующие токены/классы; тёмная тема `useTheme`; a11y.
9. Проверки реально запускай, вывод приложи честно; недоступная инфраструктура — «не проверено».
10. Paths/сигнатуры расходятся с фактом — изучи код, адаптируйся, отрази в отчёте.
    Невыполнимый пункт — не выдумывай: зафиксируй и предложи минимальную альтернативу.
11. Один задача-коммит (conventional commits).

## Шаблон отчёта

1) Файлы. 2) Решения/отклонения с причинами. 3) Вывод каждой команды гейтов.
4) Ссылка на зелёный CI. 5) Что НЕ проверено и почему. 6) Какие docs обновлены.
