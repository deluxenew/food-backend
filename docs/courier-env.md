# Курьерская подсистема — реестр env (§5.5)

Все переменные добавляются в `src/config/env.schema.ts` (zod, `z.coerce.number()` с
границами валидности) и в `.env.example`. Дефолты — канонические (продуктовые решения
владельца, §3 промта K0); изменению подлежат только через env.

| Переменная | Дефолт | Границы (zod) | Назначение |
|---|---|---|---|
| `OFFER_TTL_SECONDS` | 30 | 5–600 | TTL PENDING-оффера (экспирация → redispatch) |
| `REDISPATCH_DELAY_SECONDS` | 10 | 1–120 | Задержка переназначения после decline/expiry/cancel |
| `DISPATCH_MAX_ROUNDS` | 6 | 1–50 | Раундов диспетчеризации до эскалации менеджеру |
| `DISPATCH_ESCALATE_AFTER_SECONDS` | 300 | 30–3600 | Время без назначения → эскалация менеджеру |
| `GEO_FRESHNESS_SECONDS` | 60 | 10–600 | Свежесть geo-presence для кандидата/готовности |
| `GEO_ALERT_SECONDS` | 180 | 30–3600 | Гео-молчание с активным заказом → алерт владельцу/клиенту |
| `ARRIVAL_RADIUS_METERS` | 150 | 50–1000 | Радиус «у точки/у адреса» (авто-переходы, пуш прибытия) |
| `CONFIRM_RADIUS_METERS` | 300 | 100–2000 | Мягкий флаг: подтверждение дальше радиуса (GPS-дрейф) |
| `ETA_NEAR_MINUTES` | 3 | 1–15 | Порог пуша «заказ доставляется, курьер скоро будет» |
| `CUSTOMER_CONFIRM_WINDOW_MINUTES` | 15 | 1–120 | Окно клиентского подтверждения (молчание → AUTO_AFTER_REPORT) |
| `SPEED_ANOMALY_KMH` | 150 | 30–500 | Флаг антифрода: скорость между точками выше порога |
| `ZONE_MAX_VERTICES` | 64 | 3–256 | Максимум вершин полигона зоны курьера |
| `ZONE_MAX_AREA_KM2` | 50 | 1–500 | Максимум площади зоны (сферическая формула) |
| `CANCEL_AFTER_ACCEPT_BLOCK_THRESHOLD` | 3 | 1–20 | Cancel после accept за 7 дней → авто-BLOCKED |
| `DECLINE_WARN_THRESHOLD` | 5 | 1–50 | Отказов подряд → предупреждение владельцу |
| `COURIER_SPEED_FOOT_KMH` | 5 | 1–20 | Скорость для ETA (пешком) |
| `COURIER_SPEED_BICYCLE_KMH` | 15 | 5–40 | Скорость для ETA (вело) |
| `COURIER_SPEED_CAR_KMH` | 25 | 10–120 | Скорость для ETA (авто) |
| `CODE_MAX_ATTEMPTS` | 5 | 1–20 | Попыток подбора кода (Redis-счётчик, затем лок+событие) |

Замечания:

- Redis-TTL geo-presence (120 с) — константа модуля (существующий паттерн per-delivery
  кэша), не env; связь с `GEO_FRESHNESS_SECONDS` — freshness проверяется по возрасту
  ключа при выборе кандидатов.
- Троттлинг `courier:presence`/`courier:location` — 5 с (существующий
  `COURIER_LOCATION_THROTTLE_MS`), не дублируется.
- Секреты (подписи вебхуков, JWT) — существующие переменные, новые не требуются.