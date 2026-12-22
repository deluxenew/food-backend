/**
 * Разовая миграция legacy-загруженных файлов в реестр файлов (фаза 3).
 *
 * Что делает (по тенантам, идемпотентно — повторный запуск безопасен):
 *  - local-провайдер: фото меню с диска UPLOAD_DIR/<tenantId>/* РЕГИСТРИРУЮТСЯ
 *    в реестр files (category 'menu', ключ = фактический путь провайдера
 *    '<tenantId>/<filename>', url = getPublicUrl провайдера — совпадает с
 *    прежним URL). Файлы НЕ перемещаются, URL товаров НЕ переписываются.
 *  - yandex_cloud: копии фото меню загружаются в бакет под ключ
 *    'tenant-<tenantId>/menu/<filename>', реестр получает облачный URL,
 *    products.image_url ПЕРЕПИСЫВАЕТСЯ на облачный URL (старые локальные
 *    ссылки перестают работать после отключения статики UPLOAD_DIR).
 *  - аватары (только yandex_cloud): UPLOAD_DIR/avatars/* зеркалируются в
 *    бакет с ТЕМИЖЕ ключами 'avatars/<userId>.<ext>' (совпадают с ключами
 *    AvatarUploadService), public.users.avatar_url переписывается на
 *    облачный URL. В реестр files аватары НЕ попадают (стабильный слот,
 *    контент public-пользователя — см. docs/security.md).
 *
 * Валидация: только jpeg/png/webp по расширению (прочее пропускается);
 * contentType определяется расширением.
 *
 * Использование: npm run migrate:files  (env: STORAGE_PROVIDER, UPLOAD_DIR,
 * API_PUBLIC_URL, при yandex_cloud — YANDEX_CLOUD_*; БД через DATABASE_URL).
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { inArray, isNotNull } from 'drizzle-orm';
import { configuration } from '../src/config/configuration';
import { createStorageProvider } from '../src/common/storage/storage.module';
import { db, closeDatabase } from '../src/database/connection';
import { tenants } from '../src/database/schema/public/tenants';
import { users } from '../src/database/schema/public/users';
import { products } from '../src/database/schema/tenant/products';
import { files } from '../src/database/schema/tenant/files';
import { withTenantTx } from '../src/database/with-tenant-tx';

/** Whitelist расширений → contentType (те же форматы, что assertImageFile). */
const IMAGE_EXT_TO_TYPE: ReadonlyMap<string, string> = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
]);

interface LegacyImage {
  name: string;
  buffer: Buffer;
  sizeBytes: number;
}

/** Читает изображения из каталога (ENOENT/не-каталог → пустой список). */
async function readImages(dir: string): Promise<LegacyImage[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const images: LegacyImage[] = [];
  for (const name of names) {
    const ext = path.extname(name).toLowerCase();
    if (!IMAGE_EXT_TO_TYPE.has(ext)) continue; // не изображение — пропускаем
    const full = path.join(dir, name);
    try {
      const info = await stat(full);
      if (!info.isFile()) continue;
      const buffer = await readFile(full);
      images.push({ name, buffer, sizeBytes: buffer.length });
    } catch {
      // Нечитаемый файл — пропускаем (скрипт не должен падать на одном файле).
    }
  }
  return images;
}

interface TenantMigrationResult {
  registered: number;
  productsRewritten: number;
  avatarsMirrored: number;
  usersRewritten: number;
}

async function main(): Promise<void> {
  const env = configuration();
  const storage = createStorageProvider();
  const isCloud = env.STORAGE_PROVIDER === 'yandex_cloud';

  const tenantRows = await db.select({ id: tenants.id, slug: tenants.slug }).from(tenants);
  // eslint-disable-next-line no-console -- CLI-скрипт, вывод оператору.
  console.log(`migrate:files — провайдер ${env.STORAGE_PROVIDER}, тенантов: ${tenantRows.length}`);

  for (const tenant of tenantRows) {
    const result: TenantMigrationResult = { registered: 0, productsRewritten: 0, avatarsMirrored: 0, usersRewritten: 0 };

    // ── Фото меню: UPLOAD_DIR/<tenantId>/* ─────────────────────────────────
    const legacy = await readImages(path.join(env.UPLOAD_DIR, tenant.id));
    // Ключи/URL готовятся ВНЕ транзакции (storage-I/O отдельно от БД-транзакции).
    const prepared: Array<{ key: string; url: string; contentType: string; image: LegacyImage }> = [];
    for (const image of legacy) {
      const ext = path.extname(image.name).toLowerCase();
      const contentType = IMAGE_EXT_TO_TYPE.get(ext)!;
      // local: ключ = фактический путь на диске (файл уже на месте);
      // yandex_cloud: новый тенантовый ключ 'tenant-<tid>/menu/<name>'.
      const key = isCloud ? `tenant-${tenant.id}/menu/${image.name}` : `${tenant.id}/${image.name}`;
      if (!(await storage.exists(key))) {
        await storage.upload(image.buffer, key, contentType);
      }
      prepared.push({ key, url: storage.getPublicUrl(key), contentType, image });
    }

    if (prepared.length > 0) {
      await withTenantTx(tenant.id, async (tx) => {
        for (const item of prepared) {
          // Идемпотентно: ключ уникален в реестре — повторный запуск не дублирует.
          await tx
            .insert(files)
            .values({
              tenantId: tenant.id,
              category: 'menu',
              key: item.key,
              originalName: item.image.name.slice(0, 255),
              contentType: item.contentType,
              sizeBytes: item.image.sizeBytes,
              url: item.url,
            })
            .onConflictDoNothing({ target: files.key });
          result.registered += 1;

          if (isCloud) {
            // Переписываем image_url товаров со СТАРОЙ локальной ссылки на
            // облачную. Сравнение — по суффиксу 'uploads/<tid>/<name>' (старый
            // URL мог быть абсолютным или относительным).
            const oldSuffix = `uploads/${tenant.id}/${item.image.name}`;
            const rows = await tx
              .select({ id: products.id, imageUrl: products.imageUrl })
              .from(products)
              .where(isNotNull(products.imageUrl));
            const matched = rows.filter((row) => row.imageUrl?.endsWith(oldSuffix)).map((row) => row.id);
            if (matched.length > 0) {
              await tx.update(products).set({ imageUrl: item.url }).where(inArray(products.id, matched));
              result.productsRewritten += matched.length;
            }
          }
        }
      });
    }

    // ── Аватары (только yandex_cloud): UPLOAD_DIR/avatars/* → тот же ключ ──
    if (isCloud) {
      const avatars = await readImages(path.join(env.UPLOAD_DIR, 'avatars'));
      const avatarUsers: Array<{ key: string; url: string; name: string }> = [];
      for (const avatar of avatars) {
        const key = `avatars/${avatar.name}`; // ключ совпадает с AvatarUploadService
        if (!(await storage.exists(key))) {
          await storage.upload(avatar.buffer, key, IMAGE_EXT_TO_TYPE.get(path.extname(avatar.name).toLowerCase())!);
        }
        avatarUsers.push({ key, url: storage.getPublicUrl(key), name: avatar.name });
        result.avatarsMirrored += 1;
      }

      if (avatarUsers.length > 0) {
        // public.users — public-схема, прямой db (вне тенантовой транзакции).
        const userRows = await db.select({ id: users.id, avatarUrl: users.avatarUrl }).from(users).where(isNotNull(users.avatarUrl));
        for (const avatar of avatarUsers) {
          const oldSuffix = `uploads/avatars/${avatar.name}`;
          const matched = userRows.filter((row) => row.avatarUrl?.endsWith(oldSuffix)).map((row) => row.id);
          if (matched.length > 0) {
            await db.update(users).set({ avatarUrl: avatar.url }).where(inArray(users.id, matched));
            result.usersRewritten += matched.length;
          }
        }
      }
    }

    // eslint-disable-next-line no-console -- CLI-скрипт, вывод оператору.
    console.log(
      `migrate:files — ${tenant.slug}: menu=${result.registered}, products=${result.productsRewritten}, ` +
        `avatars=${result.avatarsMirrored}, users=${result.usersRewritten}`,
    );
  }

  await closeDatabase();
}

main().catch((error) => {
  // eslint-disable-next-line no-console -- CLI-скрипт, вывод оператору.
  console.error(error);
  process.exit(1);
});