/**
 * Seed демо-данных. Идемпотентен: повторный запуск ничего не дублирует.
 *
 * Создаёт:
 *  - public-сущности: SUPER_ADMIN, шаблоны уведомлений, глобальная рекламная
 *    кампания "My Home 3D" (tenant_id NULL);
 *  - тенантов demo-shaurma (BUSINESS) и costroma-grill (PREMIUM) со своими
 *    схемами, подписками, пользователями, меню, заказнами, очередью,
 *    доставками, платежами и outbox-событиями.
 *
 * Деньги везде в копейках (bigint). Пароль всех демо-пользователей ChangeMe123!.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { Logger } from '@nestjs/common';
import { pool, db, closeDatabase } from './connection';
import { provisionTenantSchema } from './tenant-schema.service';
import { withTenantTx } from './with-tenant-tx';
import { hashPassword } from '../common/security/password';
import { sha256Hex } from '../common/security/hashing';
import { tenants } from './schema/public/tenants';
import { users } from './schema/public/users';
import { subscriptions } from './schema/public/subscriptions';
import { invoices } from './schema/public/invoices';
import { notificationTemplates } from './schema/public/notification-templates';
import { adCampaigns } from './schema/public/ad-campaigns';
import { adCreatives } from './schema/public/ad-creatives';
import { outboxEvents } from './schema/public/outbox-events';
import { tenantSettings } from './schema/tenant/tenant-settings';
import { stations } from './schema/tenant/stations';
import { categories } from './schema/tenant/categories';
import { products } from './schema/tenant/products';
import { productModifiers } from './schema/tenant/product-modifiers';
import { modifierOptions } from './schema/tenant/modifier-options';
import { couriers } from './schema/tenant/couriers';
import { courierRatings } from './schema/tenant/courier-ratings';
import { customers } from './schema/tenant/customers';
import { orders } from './schema/tenant/orders';
import { orderItems } from './schema/tenant/order-items';
import { orderNumberSeq } from './schema/tenant/order-number-seq';
import { queueItems } from './schema/tenant/queue-items';
import { deliveryOrders } from './schema/tenant/delivery-orders';
import { payments } from './schema/tenant/payments';
import { AnalyticsService } from '../modules/analytics/analytics.service';

const logger = new Logger('seed');

const SEED_PASSWORD = 'ChangeMe123!';

const DEFAULT_COLORS = { primary: '#c2703d', secondary: '#f5e6d3', accent: '#e8b23a' };
/**
 * Часы работы ДЕМО-тенантов (demo-shaurma, costroma-grill) — пустой массив []
 * = круглосуточно (контракт api-contract.md: пустой расписание → 24/7).
 * Проверка часов для демо отключена, чтобы e2e/демо не зависели от текущего
 * времени. Реальное расписание (массив окон 10:00–23:00) проставляется только
 * НОВЫМ тенантам при провижининге — см. tenant-defaults.service.ts.
 */
const DEMO_WORKING_HOURS: Array<{ day: string; open: string; close: string }> = [];

/**
 * Демо-иконки категорий/товаров — формат "fluent-emoji:<name>" (iconify).
 * Имена сверены по коллекции fluent-emoji (api.iconify.design). Идемпотентная
 * раздача: заполняется только icon IS NULL — вручную заданные иконки не затираются.
 */
const CATEGORY_ICONS: Record<string, string> = {
  shawarma: 'fluent-emoji:burrito',
  drinks: 'fluent-emoji:cup-with-straw',
  sauces: 'fluent-emoji:jar',
  combo: 'fluent-emoji:bento-box',
};

const PRODUCT_ICONS: Record<string, string> = {
  'shaurma-chicken': 'fluent-emoji:burrito',
  'shaurma-beef': 'fluent-emoji:taco',
  'shaurma-vegetarian': 'fluent-emoji:falafel',
  'shaurma-spicy': 'fluent-emoji:hot-pepper',
  'roll-teriyaki': 'fluent-emoji:dumpling',
  'cola-05': 'fluent-emoji:canned-food',
  'tea-04': 'fluent-emoji:teacup-without-handle',
  'sauce-garlic': 'fluent-emoji:garlic',
  'sauce-cheese': 'fluent-emoji:cheese-wedge',
  'combo-1': 'fluent-emoji:sandwich',
  'combo-2': 'fluent-emoji:beverage-box',
  'set-company': 'fluent-emoji:party-popper',
};

/** Зона доставки — квадрат вокруг центра Москвы (GeoJSON Polygon). */
const DEMO_DELIVERY_ZONE = {
  type: 'Polygon',
  coordinates: [
    [
      [37.5, 55.7],
      [37.62, 55.7],
      [37.62, 55.78],
      [37.5, 55.78],
      [37.5, 55.7],
    ],
  ],
};

function schemaNameForSlug(slug: string): string {
  const schemaName = `tenant_${slug.replace(/-/g, '_')}`;
  if (!/^tenant_[a-z0-9_]{1,48}$/.test(schemaName)) {
    throw new Error(`Невалидный slug тенанта: ${slug}`);
  }
  return schemaName;
}

interface TenantSpec {
  slug: string;
  name: string;
  legalName: string;
  /** Публичный адрес точки для каталога/поиска (миграция 008). */
  address: string;
  phone: string;
  email: string;
  plan: 'BUSINESS' | 'PREMIUM';
  subscriptionKopecks: number;
  ownerEmail: string;
  /** Дополнительные пользователи тенанта (staff/courier). */
  extraUsers: Array<{ email: string; name: string; role: 'MANAGER' | 'STAFF' | 'COURIER' }>;
}

const TENANT_SPECS: TenantSpec[] = [
  {
    slug: 'demo-shaurma',
    name: 'Demo Shaurma',
    legalName: 'ООО «Демо Шаурма»',
    address: 'ул. Ленина, 10',
    phone: '+74950000001',
    email: 'info@demo.local',
    plan: 'BUSINESS',
    subscriptionKopecks: 499000, // 4 990.00 ₽/мес
    ownerEmail: 'owner@demo.local',
    extraUsers: [
      { email: 'staff@demo.local', name: 'Staff Demo', role: 'STAFF' },
      { email: 'courier@demo.local', name: 'Courier Demo', role: 'COURIER' },
    ],
  },
  {
    slug: 'costroma-grill',
    name: 'Costroma Grill',
    legalName: 'ООО «Кострома Гриль»',
    address: 'пр. Ленина, 42, Кострома',
    phone: '+74950000002',
    email: 'info@costroma.local',
    plan: 'PREMIUM',
    subscriptionKopecks: 999000, // 9 990.00 ₽/мес
    ownerEmail: 'owner@costroma.local',
    extraUsers: [],
  },
];

// ---------------------------------------------------------------------------
// Меню: 12 позиций по категориям дефолтов (шаурма/напитки/соусы/комбо).
// ---------------------------------------------------------------------------

interface ProductSeed {
  categorySlug: string;
  name: string;
  slug: string;
  description: string;
  priceKopecks: number;
  preparationTimeMin: number;
  weightGrams: number;
  tags: string[];
}

function productCatalog(): ProductSeed[] {
  return [
    {
      categorySlug: 'shawarma',
      name: 'Шаурма с курицей',
      slug: 'shaurma-chicken',
      description: 'Курица, овощи, соус, лаваш',
      priceKopecks: 25000,
      preparationTimeMin: 10,
      weightGrams: 350,
      tags: ['хит', 'острое-нет'],
    },
    {
      categorySlug: 'shawarma',
      name: 'Шаурма с говядиной',
      slug: 'shaurma-beef',
      description: 'Говядина, овощи, соус, лаваш',
      priceKopecks: 27000,
      preparationTimeMin: 12,
      weightGrams: 360,
      tags: ['хит'],
    },
    {
      categorySlug: 'shawarma',
      name: 'Шаурма вегетарианская',
      slug: 'shaurma-vegetarian',
      description: 'Фалафель, овощи, соус, лаваш',
      priceKopecks: 21000,
      preparationTimeMin: 8,
      weightGrams: 300,
      tags: ['вегетарианское'],
    },
    {
      categorySlug: 'shawarma',
      name: 'Шаурма острая с курицей',
      slug: 'shaurma-spicy',
      description: 'Курица, перец, соус шрирача',
      priceKopecks: 28000,
      preparationTimeMin: 11,
      weightGrams: 355,
      tags: ['острое'],
    },
    {
      categorySlug: 'shawarma',
      name: 'Ролл с курицей терияки',
      slug: 'roll-teriyaki',
      description: 'Курица, соус терияки, салат',
      priceKopecks: 26000,
      preparationTimeMin: 10,
      weightGrams: 320,
      tags: [],
    },
    {
      categorySlug: 'drinks',
      name: 'Кола 0.5',
      slug: 'cola-05',
      description: 'Газированный напиток',
      priceKopecks: 10000,
      preparationTimeMin: 1,
      weightGrams: 500,
      tags: [],
    },
    {
      categorySlug: 'drinks',
      name: 'Чай чёрный 0.4',
      slug: 'tea-04',
      description: 'Чёрный чай с лимоном',
      priceKopecks: 8000,
      preparationTimeMin: 3,
      weightGrams: 400,
      tags: [],
    },
    {
      categorySlug: 'sauces',
      name: 'Соус чесночный',
      slug: 'sauce-garlic',
      description: 'Чесночный соус, 50 г',
      priceKopecks: 4000,
      preparationTimeMin: 1,
      weightGrams: 50,
      tags: [],
    },
    {
      categorySlug: 'sauces',
      name: 'Соус сырный',
      slug: 'sauce-cheese',
      description: 'Сырный соус, 50 г',
      priceKopecks: 5000,
      preparationTimeMin: 1,
      weightGrams: 50,
      tags: [],
    },
    {
      categorySlug: 'combo',
      name: 'Комбо #1: шаурма + кола',
      slug: 'combo-1',
      description: 'Шаурма с курицей + Кола 0.5',
      priceKopecks: 33000,
      preparationTimeMin: 12,
      weightGrams: 850,
      tags: ['выгодно'],
    },
    {
      categorySlug: 'combo',
      name: 'Комбо #2: шаурма + чай',
      slug: 'combo-2',
      description: 'Шаурма с говядиной + Чай 0.4',
      priceKopecks: 33500,
      preparationTimeMin: 14,
      weightGrams: 760,
      tags: ['выгодно'],
    },
    {
      categorySlug: 'combo',
      name: 'Сет на компанию',
      slug: 'set-company',
      description: '2 шаурмы + 2 соуса + 2 напитка',
      priceKopecks: 69000,
      preparationTimeMin: 20,
      weightGrams: 1500,
      tags: ['для-компании'],
    },
  ];
}

// ---------------------------------------------------------------------------
// Демо-заказы: 15 штук, покрывающие все статусы и типы.
// ---------------------------------------------------------------------------

type OrderStatus = 'CREATED' | 'CONFIRMED' | 'COOKING' | 'READY' | 'DELIVERING' | 'COMPLETED' | 'CANCELLED';
type OrderType = 'DINE_IN' | 'TAKEAWAY' | 'DELIVERY';

interface OrderSeedSpec {
  status: OrderStatus;
  type: OrderType;
  /** Сколько часов назад создан заказ. */
  ageHours: number;
}

const ORDER_SPECS: OrderSeedSpec[] = [
  { status: 'CREATED', type: 'DINE_IN', ageHours: 0.2 },
  { status: 'CREATED', type: 'TAKEAWAY', ageHours: 0.3 },
  { status: 'CONFIRMED', type: 'DINE_IN', ageHours: 0.5 },
  { status: 'CONFIRMED', type: 'DELIVERY', ageHours: 0.6 },
  { status: 'COOKING', type: 'DINE_IN', ageHours: 0.8 },
  { status: 'COOKING', type: 'TAKEAWAY', ageHours: 0.9 },
  { status: 'READY', type: 'TAKEAWAY', ageHours: 1.0 },
  { status: 'READY', type: 'DELIVERY', ageHours: 1.1 },
  { status: 'DELIVERING', type: 'DELIVERY', ageHours: 1.2 },
  { status: 'COMPLETED', type: 'DINE_IN', ageHours: 3 },
  { status: 'COMPLETED', type: 'TAKEAWAY', ageHours: 5 },
  { status: 'COMPLETED', type: 'DELIVERY', ageHours: 26 },
  { status: 'COMPLETED', type: 'DELIVERY', ageHours: 30 },
  { status: 'CANCELLED', type: 'TAKEAWAY', ageHours: 8 },
  { status: 'CANCELLED', type: 'DINE_IN', ageHours: 10 },
];

function access_token_hash(): string {
  // Plaintext-токены демо-заказов не храним и не печатаем: только sha256-хеш.
  return sha256Hex(randomBytes(24).toString('base64url'));
}

/** Изменение статуса → момент времени (последовательно от createdAt). */
function statusTimestamps(createdAt: Date, status: OrderStatus) {
  const m = (minutes: number) => new Date(createdAt.getTime() + minutes * 60_000);
  switch (status) {
    case 'CREATED':
      return { confirmedAt: null, cookingAt: null, readyAt: null, completedAt: null, cancelledAt: null };
    case 'CONFIRMED':
      return { confirmedAt: m(1), cookingAt: null, readyAt: null, completedAt: null, cancelledAt: null };
    case 'COOKING':
      return { confirmedAt: m(1), cookingAt: m(3), readyAt: null, completedAt: null, cancelledAt: null };
    case 'READY':
      return { confirmedAt: m(1), cookingAt: m(3), readyAt: m(13), completedAt: null, cancelledAt: null };
    case 'DELIVERING':
      return { confirmedAt: m(1), cookingAt: m(3), readyAt: m(13), completedAt: null, cancelledAt: null };
    case 'COMPLETED':
      return { confirmedAt: m(1), cookingAt: m(3), readyAt: m(13), completedAt: m(30), cancelledAt: null };
    case 'CANCELLED':
      return { confirmedAt: null, cookingAt: null, readyAt: null, completedAt: null, cancelledAt: m(4) };
  }
}

/** Позиция в очереди — только для незавершённых заказов. */
const QUEUE_STATUSES = new Set<OrderStatus>(['CREATED', 'CONFIRMED', 'COOKING', 'READY']);

async function seedTenantDemoData(tenantId: string): Promise<void> {
  await withTenantTx(tenantId, async (tx) => {
    // --- Настройки: зона доставки, тарифы, часы работы ---
    await tx
      .insert(tenantSettings)
      .values({
        tenantId,
        colors: DEFAULT_COLORS,
        workingHours: DEMO_WORKING_HOURS,
        deliveryZone: DEMO_DELIVERY_ZONE,
        deliveryBaseFeeKopecks: 20000,
        deliveryPerKmKopecks: 3000,
        minOrderKopecks: 30000,
        currency: 'RUB',
        timezone: 'Europe/Moscow',
        acceptsOrders: true,
      })
      .onConflictDoUpdate({
        target: tenantSettings.tenantId,
        set: {
          colors: DEFAULT_COLORS,
          workingHours: DEMO_WORKING_HOURS,
          deliveryZone: DEMO_DELIVERY_ZONE,
          deliveryBaseFeeKopecks: 20000,
          deliveryPerKmKopecks: 3000,
          minOrderKopecks: 30000,
        },
      });

    // --- Станции (идемпотентно) ---
    const existingStations = await tx.select({ id: stations.id }).from(stations).where(eq(stations.tenantId, tenantId)).limit(1);
    let grillStationId: string | null = null;
    if (existingStations.length === 0) {
      const inserted = await tx
        .insert(stations)
        .values([
          { tenantId, name: 'Гриль', type: 'GRILL', capacity: 2, stepOrder: 1 },
          { tenantId, name: 'Сборка', type: 'ASSEMBLY', capacity: 3, stepOrder: 2 },
          { tenantId, name: 'Упаковка', type: 'PACKING', capacity: 4, stepOrder: 3 },
        ])
        .returning({ id: stations.id, type: stations.type });
      grillStationId = inserted.find((s) => s.type === 'GRILL')?.id ?? null;
    } else {
      const [grill] = await tx
        .select({ id: stations.id })
        .from(stations)
        .where(eq(stations.tenantId, tenantId))
        .limit(1);
      grillStationId = grill?.id ?? null;
    }

    // --- Категории (идемпотентно + F1 heal: недостающие создаются, демо-категории оживляются) ---
    const DEMO_CATEGORIES = [
      { name: 'Шаурма', slug: 'shawarma', sortOrder: 1 },
      { name: 'Напитки', slug: 'drinks', sortOrder: 2 },
      { name: 'Соусы', slug: 'sauces', sortOrder: 3 },
      { name: 'Комбо', slug: 'combo', sortOrder: 4 },
    ];
    let categoryRows = await tx
      .select({ id: categories.id, slug: categories.slug })
      .from(categories)
      .where(eq(categories.tenantId, tenantId));
    const missingCategories = DEMO_CATEGORIES.filter((c) => !categoryRows.some((r) => r.slug === c.slug));
    if (missingCategories.length > 0) {
      const insertedCategories = await tx
        .insert(categories)
        .values(missingCategories.map((c) => ({ tenantId, ...c })))
        .returning({ id: categories.id, slug: categories.slug });
      categoryRows = [...categoryRows, ...insertedCategories];
    }
    // Heal: демо-категории не должны остаться soft-deleted/неактивными после e2e-мутаций.
    await tx
      .update(categories)
      .set({ deletedAt: null, isActive: true, updatedAt: new Date() })
      .where(and(eq(categories.tenantId, tenantId), inArray(categories.slug, DEMO_CATEGORIES.map((c) => c.slug))));
    const categoryBySlug = new Map(categoryRows.map((c) => [c.slug, c.id]));

    // --- seq номеров заказов ---
    await tx.insert(orderNumberSeq).values({ tenantId, lastNumber: 0 }).onConflictDoNothing();
    // F1 heal: seq не должен отставать от фактического MAX(order_number)
    // (прямые вставки прошлых сидов давали duplicate key на каждом заказе).
    await tx
      .update(orderNumberSeq)
      .set({
        lastNumber: sql`GREATEST(${orderNumberSeq.lastNumber}, COALESCE((SELECT MAX(${orders.orderNumber}) FROM ${orders} WHERE ${orders.tenantId} = ${tenantId}), 0))`,
      })
      .where(eq(orderNumberSeq.tenantId, tenantId));

    // --- Продукты (идемпотентно по slug + F1 heal) ---
    // Раньше сид вставлял каталог только в пустую таблицу: soft-delete из e2e и
    // дрейф каталога (старые слаги в БД) навсегда ломали публичное меню и заказы
    // (18 ложных 422). Теперь каждый запуск: отсутствующие каталог-позиции
    // создаются, существующие оживляются и освежаются полями каталога.
    const catalog = productCatalog();
    const existingBySlug = new Map(
      (
        await tx
          .select({ id: products.id, slug: products.slug })
          .from(products)
          .where(eq(products.tenantId, tenantId))
      ).map((r) => [r.slug, r.id]),
    );
    const productIdBySlug = new Map<string, string>(existingBySlug);
    for (const [index, p] of catalog.entries()) {
      const categoryId = categoryBySlug.get(p.categorySlug) ?? categoryRows[0]!.id;
      const fields = {
        categoryId,
        name: p.name,
        description: p.description,
        priceKopecks: p.priceKopecks,
        preparationTimeMin: p.preparationTimeMin,
        weightGrams: p.weightGrams,
        tags: p.tags,
        sortOrder: index,
        isAvailable: true,
        deletedAt: null,
        updatedAt: new Date(),
      };
      const existingId = existingBySlug.get(p.slug);
      if (existingId) {
        await tx.update(products).set(fields).where(eq(products.id, existingId));
      } else {
        const [inserted] = await tx
          .insert(products)
          .values({ tenantId, slug: p.slug, ...fields })
          .returning({ id: products.id });
        if (inserted) productIdBySlug.set(p.slug, inserted.id);
      }
    }

    // Heal модификаторов: у каталог-позиций «Размер» не обязан быть isRequired —
    // обязательность из старых сидов/тестов ломала создание заказа без опций (422).
    const catalogIds = [...productIdBySlug.values()];
    if (catalogIds.length > 0) {
      await tx
        .update(productModifiers)
        .set({ isRequired: false, updatedAt: new Date() })
        .where(
          and(
            eq(productModifiers.tenantId, tenantId),
            inArray(productModifiers.productId, catalogIds),
            eq(productModifiers.name, 'Размер'),
          ),
        );
    }
    // Первые две шаурмы каталога должны иметь «Размер» (необязательный) с опциями.
    const sizeTargets = catalog.filter((p) => p.slug.startsWith('shaurma-')).slice(0, 2);
    for (const target of sizeTargets) {
      const productId = productIdBySlug.get(target.slug);
      if (!productId) continue;
      const existingSize = await tx
        .select({ id: productModifiers.id })
        .from(productModifiers)
        .where(and(eq(productModifiers.tenantId, tenantId), eq(productModifiers.productId, productId), eq(productModifiers.name, 'Размер')))
        .limit(1);
      if (existingSize.length === 0) {
        const [modifier] = await tx
          .insert(productModifiers)
          .values({ tenantId, productId, name: 'Размер', isRequired: false, maxSelect: 1 })
          .returning({ id: productModifiers.id });
        if (modifier) {
          await tx.insert(modifierOptions).values([
            { tenantId, modifierId: modifier.id, name: 'Стандарт', priceDeltaKopecks: 0, isDefault: true, sortOrder: 1 },
            { tenantId, modifierId: modifier.id, name: 'Большой', priceDeltaKopecks: 5000, isDefault: false, sortOrder: 2 },
          ]);
        }
      }
    }

    // --- Курьеры ---
    const existingCouriers = await tx.select({ id: couriers.id }).from(couriers).where(eq(couriers.tenantId, tenantId)).limit(1);
    if (existingCouriers.length === 0) {
      await tx.insert(couriers).values([
        { tenantId, name: 'Иван Курьер', phone: '+79000000010', status: 'AVAILABLE' },
        { tenantId, name: 'Пётр Курьер', phone: '+79000000011', status: 'OFFLINE' },
      ]);
    }

    // --- Демо-оценки курьеров (идемпотентно: UNIQUE delivery_id) ---
    const deliveredWithCourier = await tx
      .select({ id: deliveryOrders.id })
      .from(deliveryOrders)
      .where(
        and(
          eq(deliveryOrders.tenantId, tenantId),
          eq(deliveryOrders.status, 'DELIVERED'),
          sql`${deliveryOrders.courierId} IS NOT NULL`,
        ),
      )
      .limit(10);
    if (deliveredWithCourier.length > 0) {
      const starsCycle = [5, 4, 5, 5, 4];
      await tx
        .insert(courierRatings)
        .values(deliveredWithCourier.map((d, i) => ({ tenantId, deliveryId: d.id, stars: starsCycle[i % starsCycle.length]! })))
        .onConflictDoNothing({ target: courierRatings.deliveryId });
    }

    // --- Клиенты ---
    const existingCustomers = await tx.select({ id: customers.id }).from(customers).where(eq(customers.tenantId, tenantId)).limit(1);
    const customerIds: string[] = [];
    if (existingCustomers.length === 0) {
      const inserted = await tx
        .insert(customers)
        .values(
          Array.from({ length: 6 }, (_, i) => ({
            tenantId,
            name: `Клиент ${i + 1}`,
            phone: `+790010000${String(i).padStart(2, '0')}`,
            email: `client${i + 1}@demo.local`,
          })),
        )
        .returning({ id: customers.id });
      customerIds.push(...inserted.map((c) => c.id));
    } else {
      const rows = await tx.select({ id: customers.id }).from(customers).where(eq(customers.tenantId, tenantId));
      customerIds.push(...rows.map((c) => c.id));
    }

    // --- Заказны (15, идемпотентно по seq) ---
    const [seq] = await tx.select({ lastNumber: orderNumberSeq.lastNumber }).from(orderNumberSeq).where(eq(orderNumberSeq.tenantId, tenantId)).limit(1);
    if ((seq?.lastNumber ?? 0) === 0) {
      const catalog = await tx.select({ id: products.id, name: products.name, priceKopecks: products.priceKopecks }).from(products);

      const orderValues: Array<typeof orders.$inferInsert> = [];
      for (let i = 0; i < ORDER_SPECS.length; i++) {
        const spec = ORDER_SPECS[i]!;
        const createdAt = new Date(Date.now() - spec.ageHours * 3_600_000);
        const productCount = (i % 3) + 1;
        const items = Array.from({ length: productCount }, (_, j) => catalog[(i + j) % catalog.length]!);
        const subtotal = items.reduce((sum, item, j) => sum + item.priceKopecks * ((j % 2) + 1), 0);
        const deliveryFee = spec.type === 'DELIVERY' ? 20000 + 3000 * ((i % 3) + 1) : 0;
        const timestamps = statusTimestamps(createdAt, spec.status);

        orderValues.push({
          tenantId,
          orderNumber: i + 1,
          customerId: customerIds.length > 0 ? customerIds[i % customerIds.length]! : null,
          status: spec.status,
          orderType: spec.type,
          subtotalKopecks: subtotal,
          discountKopecks: 0,
          deliveryFeeKopecks: deliveryFee,
          totalKopecks: subtotal + deliveryFee,
          comment: null,
          deliveryAddress:
            spec.type === 'DELIVERY'
              ? { lat: 55.74 + (i % 5) * 0.01, lon: 37.53 + (i % 4) * 0.02, text: `ул. Демо, д. ${i + 1}` }
              : null,
          customerAccessTokenHash: access_token_hash(),
          createdAt,
          ...timestamps,
        });
      }

      const insertedOrders = await tx.insert(orders).values(orderValues).returning({
        id: orders.id,
        status: orders.status,
        orderType: orders.orderType,
        totalKopecks: orders.totalKopecks,
        customerId: orders.customerId,
        orderNumber: orders.orderNumber,
        deliveryFeeKopecks: orders.deliveryFeeKopecks,
        confirmedAt: orders.confirmedAt,
        cookingAt: orders.cookingAt,
        readyAt: orders.readyAt,
        completedAt: orders.completedAt,
      });

      // Позиции заказа: снапшоты цен и имён.
      const itemRows: Array<typeof orderItems.$inferInsert> = [];
      for (let i = 0; i < orderValues.length; i++) {
        const order = insertedOrders[i]!;
        const productCount = (i % 3) + 1;
        for (let j = 0; j < productCount; j++) {
          const product = catalog[(i + j) % catalog.length]!;
          const quantity = (j % 2) + 1;
          itemRows.push({
            orderId: order.id,
            productId: product.id,
            productNameSnapshot: product.name,
            quantity,
            unitPriceKopecksSnapshot: product.priceKopecks,
            modifiers: [],
            totalPriceKopecks: product.priceKopecks * quantity,
          });
        }
      }
      await tx.insert(orderItems).values(itemRows);

      // Очередь: незавершённые заказы.
      const queueRows: Array<typeof queueItems.$inferInsert> = [];
      let position = 0;
      for (const order of insertedOrders) {
        if (!QUEUE_STATUSES.has(order.status)) continue;
        position += 1;
        queueRows.push({
          tenantId,
          orderId: order.id,
          stationId: grillStationId,
          priority: 3,
          position,
          estimatedMinutes: 10 + (position - 1) * 5,
        });
      }
      if (queueRows.length > 0) await tx.insert(queueItems).values(queueRows);

      // Доставки: строка delivery_orders на каждый DELIVERY-заказ.
      const deliveryRows: Array<typeof deliveryOrders.$inferInsert> = [];
      for (const order of insertedOrders) {
        if (order.orderType !== 'DELIVERY') continue;
        const status =
          order.status === 'COMPLETED' ? 'DELIVERED'
          : order.status === 'DELIVERING' ? 'ASSIGNED'
          : order.status === 'CANCELLED' ? 'CANCELLED'
          : 'WAITING';
        deliveryRows.push({
          tenantId,
          orderId: order.id,
          courierId: null,
          status,
          pickupAddress: { text: 'ул. Центральная, д. 1', lat: 55.75, lon: 37.62 },
          deliveryAddress: { lat: 55.74, lon: 37.55, text: `ул. Демо, д. ${order.orderNumber}` },
          distanceMeters: 1500 + order.orderNumber * 100,
          estimatedMinutes: 25,
          actualMinutes: status === 'DELIVERED' ? 28 : null,
          feeKopecks: order.deliveryFeeKopecks,
          assignedAt: status === 'ASSIGNED' ? new Date() : null,
          deliveredAt: status === 'DELIVERED' ? new Date() : null,
        });
      }
      if (deliveryRows.length > 0) await tx.insert(deliveryOrders).values(deliveryRows);

      // Платежи: COMPLETED → PAID, остальные → PENDING.
      const paymentRows: Array<typeof payments.$inferInsert> = insertedOrders.map((order) => ({
        tenantId,
        orderId: order.id,
        method: order.orderType === 'DELIVERY' || order.status === 'COMPLETED' ? 'ONLINE' : 'CASH',
        status: order.status === 'COMPLETED' ? 'PAID' : 'PENDING',
        amountKopecks: order.totalKopecks,
        provider: 'mock',
        providerPaymentId: `mock_${randomUUID()}`,
        paidAt: order.status === 'COMPLETED' ? order.completedAt : null,
      }));
      await tx.insert(payments).values(paymentRows);

      // Outbox-события (в той же транзакции): created / status_changed / payment.paid.
      const outboxRows: Array<typeof outboxEvents.$inferInsert> = [];
      for (let i = 0; i < insertedOrders.length; i++) {
        const order = insertedOrders[i]!;
        const spec = ORDER_SPECS[i]!;
        outboxRows.push({
          tenantId,
          eventType: 'order.created',
          aggregateType: 'order',
          aggregateId: order.id,
          payload: { v: 1, orderId: order.id, orderNumber: order.orderNumber, orderType: order.orderType, totalKopecks: order.totalKopecks, customerId: order.customerId },
        });
        if (spec.status !== 'CREATED') {
          outboxRows.push({
            tenantId,
            eventType: 'order.status_changed',
            aggregateType: 'order',
            aggregateId: order.id,
            payload: { v: 1, orderId: order.id, status: order.status },
          });
        }
        if (spec.status === 'COMPLETED') {
          outboxRows.push({
            tenantId,
            eventType: 'payment.paid',
            aggregateType: 'payment',
            aggregateId: order.id,
            payload: { v: 1, orderId: order.id, amountKopecks: order.totalKopecks, customerId: order.customerId },
          });
        }
      }
      await tx.insert(outboxEvents).values(outboxRows);

      await tx.update(orderNumberSeq).set({ lastNumber: ORDER_SPECS.length }).where(eq(orderNumberSeq.tenantId, tenantId));
    }

    // --- R1.1a heal: демо-курьер (courier@demo.local, роль COURIER) получает
    // привязанный tenant-профиль (couriers.userId) и ≥2 назначенные доставки
    // в разных статусах. Идемпотентно: на существующих тенантах добирает недостающее.
    const [demoCourierUser] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.email, 'courier@demo.local'), eq(users.tenantId, tenantId), eq(users.role, 'COURIER')))
      .limit(1);
    if (demoCourierUser) {
      const [existingProfile] = await tx
        .select({ id: couriers.id })
        .from(couriers)
        .where(and(eq(couriers.tenantId, tenantId), eq(couriers.userId, demoCourierUser.id), isNull(couriers.deletedAt)))
        .limit(1);
      let profileId = existingProfile?.id;
      if (!profileId) {
        const [inserted] = await tx
          .insert(couriers)
          // K1: сид-курьер считается давно допущенным (новые саморегистрации — PENDING).
          .values({ tenantId, userId: demoCourierUser.id, name: 'Courier Demo', phone: '+79000000012', status: 'AVAILABLE', approval: 'APPROVED' })
          .returning({ id: couriers.id });
        profileId = inserted?.id;
      }
      if (profileId) {
        const mine = await tx
          .select({ id: deliveryOrders.id })
          .from(deliveryOrders)
          .where(and(eq(deliveryOrders.tenantId, tenantId), eq(deliveryOrders.courierId, profileId)));
        if (mine.length < 2) {
          const waiting = await tx
            .select({ id: deliveryOrders.id })
            .from(deliveryOrders)
            .where(and(eq(deliveryOrders.tenantId, tenantId), eq(deliveryOrders.status, 'WAITING'), sql`${deliveryOrders.courierId} IS NULL`))
            .orderBy(asc(deliveryOrders.createdAt))
            .limit(2 - mine.length);
          let idx = mine.length;
          for (const row of waiting) {
            idx += 1;
            const now = new Date();
            await tx
              .update(deliveryOrders)
              .set(
                idx === 1
                  ? { courierId: profileId, status: 'ASSIGNED' as const, assignedAt: now }
                  : { courierId: profileId, status: 'PICKED_UP' as const, assignedAt: now, pickedUpAt: now },
              )
              .where(eq(deliveryOrders.id, row.id));
          }
        }
        // R1.1b: в ленте курьера всегда есть ≥1 свободная WAITING (для accept);
        // если тесты её приняли — пополняем на шаблоне существующего DELIVERY-заказа.
        const [freeWaiting] = await tx
          .select({ id: deliveryOrders.id })
          .from(deliveryOrders)
          .where(and(eq(deliveryOrders.tenantId, tenantId), eq(deliveryOrders.status, 'WAITING'), sql`${deliveryOrders.courierId} IS NULL`))
          .limit(1);
        if (!freeWaiting) {
          const [template] = await tx
            .select()
            .from(orders)
            .where(and(eq(orders.tenantId, tenantId), eq(orders.orderType, 'DELIVERY')))
            .orderBy(asc(orders.createdAt))
            .limit(1);
          if (template) {
            const [seqRow] = await tx
              .update(orderNumberSeq)
              .set({ lastNumber: sql`${orderNumberSeq.lastNumber} + 1` })
              .where(eq(orderNumberSeq.tenantId, tenantId))
              .returning({ lastNumber: orderNumberSeq.lastNumber });
            const [created] = await tx
              .insert(orders)
              .values({
                tenantId,
                orderNumber: seqRow?.lastNumber ?? template.orderNumber + 1,
                customerId: template.customerId,
                status: 'CONFIRMED',
                orderType: 'DELIVERY',
                subtotalKopecks: template.subtotalKopecks,
                discountKopecks: 0,
                deliveryFeeKopecks: template.deliveryFeeKopecks,
                totalKopecks: template.totalKopecks,
                deliveryAddress: template.deliveryAddress ?? { text: 'ул. Демо, heal-waiting', lat: 55.75, lon: 37.55 },
                customerAccessTokenHash: sha256Hex(randomUUID()),
              })
              .returning({ id: orders.id });
            if (created) {
              await tx.insert(deliveryOrders).values({
                tenantId,
                orderId: created.id,
                status: 'WAITING',
                pickupAddress: { text: 'Точка выдачи' },
                deliveryAddress: template.deliveryAddress ?? { text: 'ул. Демо, heal-waiting', lat: 55.75, lon: 37.55 },
                feeKopecks: template.deliveryFeeKopecks,
              });
            }
          }
        }
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Public-сущности
// ---------------------------------------------------------------------------

async function seedPublicData(): Promise<void> {
  const passwordHash = await hashPassword(SEED_PASSWORD);

  // SUPER_ADMIN — единственный платформенный пользователь.
  const existingAdmin = await db.select({ id: users.id }).from(users).where(eq(users.email, 'admin@platform.local')).limit(1);
  if (existingAdmin.length === 0) {
    await db.insert(users).values({
      email: 'admin@platform.local',
      name: 'Platform Admin',
      role: 'SUPER_ADMIN',
      tenantId: null,
      passwordHash,
    });
  }

  // Шаблоны уведомлений (upsert по slug).
  const templates = [
    {
      slug: 'order_created',
      titleTemplate: 'Заказ №{{orderNumber}} принят',
      bodyTemplate: 'Ваш заказ №{{orderNumber}} на сумму {{total}} принят. Ожидайте подтверждения.',
      channels: ['PUSH', 'EMAIL'],
    },
    {
      slug: 'order_confirmed',
      titleTemplate: 'Заказ №{{orderNumber}} подтверждён',
      bodyTemplate: 'Заказ №{{orderNumber}} подтверждён и передан на кухню.',
      channels: ['PUSH'],
    },
    {
      slug: 'order_cooking',
      titleTemplate: 'Заказ №{{orderNumber}} готовится',
      bodyTemplate: 'Ваш заказ №{{orderNumber}} уже готовится. Ориентировочное время: {{eta}} мин.',
      channels: ['PUSH'],
    },
    {
      slug: 'order_ready',
      titleTemplate: 'Заказ №{{orderNumber}} готов',
      bodyTemplate: order_readyBody(),
      channels: ['PUSH'],
    },
    {
      slug: 'order_delivering',
      titleTemplate: 'Заказ №{{orderNumber}} в пути',
      bodyTemplate: 'Курьер доставляет ваш заказ №{{orderNumber}}. Ожидание: {{eta}} мин.',
      channels: ['PUSH'],
    },
    {
      slug: 'order_completed',
      titleTemplate: 'Заказ №{{orderNumber}} завершён',
      bodyTemplate: 'Спасибо за заказ №{{orderNumber}}! Будем рады видеть вас снова.',
      channels: ['PUSH', 'EMAIL'],
    },
    {
      slug: 'order_cancelled',
      titleTemplate: 'Заказ №{{orderNumber}} отменён',
      bodyTemplate: 'Заказ №{{orderNumber}} отменён. Причина: {{reason}}.',
      channels: ['PUSH', 'EMAIL', 'SMS'],
    },
    {
      slug: 'payment_paid',
      titleTemplate: 'Оплата получена',
      bodyTemplate: 'Оплата заказа №{{orderNumber}} на сумму {{total}} получена. Спасибо!',
      channels: ['PUSH', 'EMAIL'],
    },
    {
      slug: 'queue_position_changed',
      titleTemplate: 'Ваш заказ в очереди',
      bodyTemplate: 'Заказ №{{orderNumber}}: позиция в очереди {{position}}, ожидание {{eta}} мин.',
      channels: ['PUSH'],
    },
    // --- K1 «Ответственная доставка»: решения владельца по курьеру ---
    // Только шаблоны; отправка подключается в волнах K2/K6 (outbox/push).
    {
      slug: 'courier_approved',
      titleTemplate: 'Вы допущены к доставкам',
      bodyTemplate: 'Здравствуйте, {{courierName}}! Ваша заявка курьера одобрена. Можно настраивать рабочую зону и выходить на смену.',
      channels: ['PUSH'],
    },
    {
      slug: 'courier_rejected',
      titleTemplate: 'Заявка курьера отклонена',
      bodyTemplate: 'Здравствуйте, {{courierName}}! К сожалению, ваша заявка отклонена. Причина: {{reason}}. Вы можете обратиться к владельцу точки.',
      channels: ['PUSH'],
    },
    {
      slug: 'courier_blocked',
      titleTemplate: 'Доступ курьера ограничен',
      bodyTemplate: 'Здравствуйте, {{courierName}}! Вы временно заблокированы на точке. Причина: {{reason}}. Для разъяснений обратитесь к владельцу.',
      channels: ['PUSH'],
    },
    // --- K2 «Ответственная доставка»: watchdog гео-молчания (outbox courier.geo_lost) ---
    // Slug общий для курьера и клиента (docs/api-contract.md, список шаблонов K2).
    // customerId резолвится из vars.orderId (source='active_order'); source='shift'
    // (без заказа) NotificationsService пропускает — курьер informed через /staff.
    {
      slug: 'delivery_geo_lost',
      titleTemplate: 'Связь с курьером потеряна',
      bodyTemplate: 'Курьер {{courierName}} не передаёт геопозицию. Мы уже решаем проблему — спасибо за ожидание.',
      channels: ['PUSH'],
    },
  ];
  for (const template of templates) {
    await db
      .insert(notificationTemplates)
      .values(template)
      .onConflictDoUpdate({
        target: notificationTemplates.slug,
        set: { titleTemplate: template.titleTemplate, bodyTemplate: template.bodyTemplate, channels: template.channels },
      });
  }

  // Глобальная рекламная кампания "My Home 3D" (tenant_id NULL → всем тенантам).
  // Креатив ведёт на ВНЕШНИЙ продукт (абсолютный ctaUrl из MY_HOME_3D_URL),
  // не на /menu. Идемпотентно: повторный seed обновляет creatives кампании
  // (у adCreatives нет unique на (campaignId,title) — апдейт существующих строк).
  const creative = {
    title: 'My Home 3D — спроектируй свой дом в 3D',
    description: 'Планировка, электрика по ПУЭ/ГОСТ, path tracing визуализация. Бесплатно в браузере.',
    imageUrl: null,
    ctaText: 'Открыть 3D-проект',
    // Пустое/не заданное значение → дефолт (|| покрывает и undefined и ''
    // из «MY_HOME_3D_URL=» в .env; чистый ?? не покрыл бы пустую строку).
    ctaUrl: process.env.MY_HOME_3D_URL?.trim() || 'https://myhome3d.ru',
    sortOrder: 0,
  };
  const existingCampaign = await db.select({ id: adCampaigns.id }).from(adCampaigns).where(eq(adCampaigns.name, 'My Home 3D')).limit(1);
  if (existingCampaign.length === 0) {
    const [campaign] = await db
      .insert(adCampaigns)
      .values({
        tenantId: null,
        name: 'My Home 3D',
        type: 'BANNER',
        placement: 'MENU_BOTTOM',
        targeting: {},
        startsAt: new Date(Date.now() - 24 * 3_600_000),
        endsAt: new Date(Date.now() + 30 * 24 * 3_600_000),
        isActive: true,
        priority: 10,
      })
      .returning({ id: adCampaigns.id });
    await db.insert(adCreatives).values({ campaignId: campaign!.id, ...creative });
  } else {
    // Кампания есть — обновляем креативы под контракт (title/description/CTA).
    const campaignId = existingCampaign[0]!.id;
    await db
      .update(adCreatives)
      .set(creative)
      .where(eq(adCreatives.campaignId, campaignId));
  }
}

function order_readyBody(): string {
  return 'Заказ №{{orderNumber}} готов! Заберите его по готовности или ждите курьера.';
}

// ---------------------------------------------------------------------------
// Тенанты
// ---------------------------------------------------------------------------

/**
 * Идемпотентная раздача демо-иконок категориям/товарам по slug.
 * Заполняет ТОЛЬКО пустые icon — вручную заданные значения не затираются.
 * Вызывается для новых и существующих демо-тенантов (повторный seed безопасен).
 */
async function assignDemoIcons(tenantId: string): Promise<void> {
  await withTenantTx(tenantId, async (tx) => {
    for (const [slug, icon] of Object.entries(CATEGORY_ICONS)) {
      await tx
        .update(categories)
        .set({ icon })
        .where(and(eq(categories.tenantId, tenantId), eq(categories.slug, slug), isNull(categories.icon)));
    }
    for (const [slug, icon] of Object.entries(PRODUCT_ICONS)) {
      await tx
        .update(products)
        .set({ icon })
        .where(and(eq(products.tenantId, tenantId), eq(products.slug, slug), isNull(products.icon)));
    }
  });
}

async function seedTenant(spec: TenantSpec): Promise<void> {
  const schemaName = schemaNameForSlug(spec.slug);

  const existing = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, spec.slug)).limit(1);
  if (existing.length > 0) {
    // Повторный прогон сида: демо-тенанты уже есть. Обновляем им workingHours
    // в [] (24/7) — идемпотентно, чтобы повторный seed приводил демо-часы к
    // контракту (пустой массив = круглосуточно), даже если раньше был dict-формат.
    const tenantId = existing[0]!.id;
    logger.log(`Тенант ${spec.slug} уже существует — обновляю workingHours (демо = 24/7)`);
    // Адрес каталога (миграция 008) приводим к демо-значению идемпотентно.
    await db.update(tenants).set({ address: spec.address }).where(eq(tenants.id, tenantId));
    await withTenantTx(tenantId, async (tx) => {
      await tx
        .update(tenantSettings)
        .set({ workingHours: DEMO_WORKING_HOURS, updatedAt: new Date() })
        .where(eq(tenantSettings.tenantId, tenantId));
    });
    // F1 heal: повторный запуск сида обязан лечить демо-каталог
    // (восстанавливать soft-deleted позиции, создавать отсутствующие,
    // сбрасывать isRequired у «Размер») — иначе e2e мутации накапливаются
    // вечно (18 ложных 422). seedTenantDemoData идемпотентна (guard'ы внутри).
    await seedTenantDemoData(tenantId);
    // Демо-иконки добираются и на существующих тенантах (идемпотентно).
    await assignDemoIcons(tenantId);
    // F2 heal: демо-подписка должна существовать, даже если тенант был создан
    // раньше (или его подписку удалили) — иначе e2e platform-subscriptions не
    // находит demo-подписку и T1–T5 падают каскадом. Идемпотентно: вставляем
    // только при отсутствии подписки у тенанта.
    const [existingSub] = await db
      .select({ id: subscriptions.id })
      .from(subscriptions)
      .where(eq(subscriptions.tenantId, tenantId))
      .limit(1);
    if (!existingSub) {
      await db.insert(subscriptions).values({
        tenantId,
        plan: spec.plan,
        amountKopecks: spec.subscriptionKopecks,
        status: 'ACTIVE',
        currentPeriodEnd: new Date(Date.now() + 30 * 24 * 3_600_000),
        nextBillingAt: new Date(Date.now() + 30 * 24 * 3_600_000),
      });
      logger.log(`Демо-подписка ${spec.slug} восстановлена (${spec.plan})`);
    }
    return;
  }

  // 1. Схема тенанта (CREATE SCHEMA + tenant-миграции, одна транзакция).
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await provisionTenantSchema(client, schemaName);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  // 2. Строка тенанта + подписка.
  const [tenant] = await db
    .insert(tenants)
    .values({
      slug: spec.slug,
      schemaName,
      name: spec.name,
      legalName: spec.legalName,
      address: spec.address,
      phone: spec.phone,
      email: spec.email,
      plan: spec.plan,
      status: 'ACTIVE',
      settings: {},
    })
    .returning({ id: tenants.id });
  const tenantId = tenant!.id;

  await db.insert(subscriptions).values({
    tenantId,
    plan: spec.plan,
    amountKopecks: spec.subscriptionKopecks,
    status: 'ACTIVE',
    currentPeriodEnd: new Date(Date.now() + 30 * 24 * 3_600_000),
    nextBillingAt: new Date(Date.now() + 30 * 24 * 3_600_000),
  });

  // 3. Пользователи (пароль ChangeMe123!).
  const passwordHash = await hashPassword(SEED_PASSWORD);
  await db.insert(users).values([
    { email: spec.ownerEmail, name: `${spec.name} Owner`, role: 'TENANT_OWNER', tenantId, passwordHash },
    ...spec.extraUsers.map((u) => ({ email: u.email, name: u.name, role: u.role, tenantId, passwordHash })),
  ]);

  // 4. Демо-данные тенанта.
  await seedTenantDemoData(tenantId);

  // 4.5. Демо-иконки категорий/товаров (идемпотентно: только пустые icon).
  await assignDemoIcons(tenantId);

  // 5. Демо-агрегаты статистики (иначе nightly-джоба ещё не отработала → дашборды пустые).
  await seedStatsForTenant(tenantId);

  logger.log(`Тенант ${spec.slug} создан (${spec.plan}), schema=${schemaName}`);
}

/**
 * Наполняет order_stats_daily за последние N дней идемпотентной агрегацией
 * (upsert по PK). Нужно, чтобы дашборды аналитики не были пустыми до первого
 * ночного прогона. Ad-агрегация тоже вызывается, но при пустых impression-ах
 * просто не создаёт строк.
 */
export async function seedStatsForTenant(tenantId: string, days = 14): Promise<void> {
  const analytics = new AnalyticsService();
  const today = new Date();
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(today.getTime() - i * 24 * 3_600_000);
    await analytics.aggregateDay(tenantId, day);
  }
}

/**
 * Демо-инвойсы (B-SA2). Идемпотентны: только при пустой таблице `invoices`
 * (после продлений таблица непустая — повторный seed ничего не дублирует).
 * demo-shaurma — 2 PAID (прошлые периоды) + 1 PENDING (текущий);
 * costroma-grill — 1 PENDING. Сумма = amountKopecks подписки, provider mock.
 */
async function seedDemoInvoices(): Promise<void> {
  const existing = await db.select({ id: invoices.id }).from(invoices).limit(1);
  if (existing.length > 0) return;

  const day = 24 * 3_600_000;
  const now = Date.now();
  for (const spec of TENANT_SPECS) {
    const [tenant] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, spec.slug)).limit(1);
    if (!tenant) continue;
    const [sub] = await db
      .select({ id: subscriptions.id })
      .from(subscriptions)
      .where(eq(subscriptions.tenantId, tenant.id))
      .limit(1);

    const pending = (createdAtDaysAgo: number) => ({
      tenantId: tenant.id,
      subscriptionId: sub?.id ?? null,
      amountKopecks: spec.subscriptionKopecks,
      status: 'PENDING' as const,
      provider: 'mock',
      createdAt: new Date(now - createdAtDaysAgo * day),
    });
    const paid = (createdAtDaysAgo: number) => ({
      tenantId: tenant.id,
      subscriptionId: sub?.id ?? null,
      amountKopecks: spec.subscriptionKopecks,
      status: 'PAID' as const,
      provider: 'mock',
      createdAt: new Date(now - createdAtDaysAgo * day),
      paidAt: new Date(now - (createdAtDaysAgo - 1) * day),
    });

    const values: Array<typeof invoices.$inferInsert> =
      spec.slug === 'demo-shaurma' ? [paid(60), paid(30), pending(2)] : [pending(1)];
    await db.insert(invoices).values(values);
    logger.log(`Инвойсы ${spec.slug}: добавлено ${values.length}`);
  }
}

/** Точка входа для CLI (npm run db:seed) и для e2e globalSetup. */
export async function runSeed(): Promise<void> {
  await seedPublicData();
  for (const spec of TENANT_SPECS) {
    await seedTenant(spec);
  }
  await seedDemoInvoices();
  logger.log('Seed завершён. Демо-доступы:');
  logger.log('  admin@platform.local / owner@demo.local / staff@demo.local / courier@demo.local — пароль ChangeMe123!');
  // Пул закрывается только CLI-запуском; globalSetup e2e закрывает сам в teardown.
  if (require.main === module) await closeDatabase();
}

if (require.main === module) {
  runSeed().catch((error) => {
    logger.error(`Seed прерван: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}