/**
 * Платформенное управление пользователями (B-SA1, SUPER_ADMIN): кросс-тенантный
 * список public.users (joined-тенант), смена роли/статуса, создание owner для
 * существующего тенанта, кросс-тенантный инвайт (делегирование StaffService.invite).
 * Инварианты — паритет tenant-сторony (staff.service): себя не деактивируем,
 * последнего активного TENANT_OWNER точки не понижаем/не деактивируем.
 */
import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { and, count, desc, eq, ilike, or } from 'drizzle-orm';
import { db } from '../../database/connection';
import { users, type userRoleEnum } from '../../database/schema/public/users';
import { tenants } from '../../database/schema/public/tenants';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { recordAudit } from '../../common/interceptors/audit.interceptor';
import { requestContext } from '../../common/context/request-context';
import { PasswordService } from '../auth/password.service';
import { TokensService } from '../auth/tokens.service';
import { StaffService } from './staff.service';
import type { PlatformOwnerDto, PlatformStaffInviteDto, PlatformUserQueryDto } from './dto/platform-users.dto';

type Role = (typeof userRoleEnum.enumValues)[number];

export interface PlatformUserRow {
  id: string;
  email: string | null;
  phone: string | null;
  name: string;
  role: Role;
  tenantId: string | null;
  tenantSlug: string | null;
  tenantName: string | null;
  isActive: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

/** Подстановка LIKE-метасимволов в паттерн поиска (backslash — дефолтный escape в PG LIKE). */
export function likePattern(search: string): string {
  return `%${search.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

@Injectable()
export class PlatformUsersService {
  constructor(
    private readonly password: PasswordService,
    private readonly tokens: TokensService,
    private readonly staff: StaffService,
  ) {}

  async list(query: PlatformUserQueryDto): Promise<{ items: PlatformUserRow[]; total: number }> {
    const conditions = [];
    if (query.tenantId) conditions.push(eq(users.tenantId, query.tenantId));
    if (query.role) conditions.push(eq(users.role, query.role));
    if (query.isActive !== undefined) conditions.push(eq(users.isActive, query.isActive));
    if (query.search) {
      const pattern = likePattern(query.search);
      conditions.push(or(ilike(users.email, pattern), ilike(users.name, pattern), ilike(users.phone, pattern)));
    }
    const where = conditions.length > 0 ? and(...conditions) : undefined;

    const rows = await db
      .select({ user: users, tenantSlug: tenants.slug, tenantName: tenants.name })
      .from(users)
      .leftJoin(tenants, eq(users.tenantId, tenants.id))
      .where(where)
      .orderBy(desc(users.createdAt))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);
    const totals = await db.select({ total: count() }).from(users).where(where);

    return {
      items: rows.map((row) => toPlatformUserRow(row.user, row.tenantSlug, row.tenantName)),
      total: totals[0]?.total ?? 0,
    };
  }

  async changeRole(userId: string, role: Role, actorId: string): Promise<PlatformUserRow> {
    const target = await this.findUser(userId);
    if (userId === actorId) throw new AppError(ErrorCode.CONFLICT, 'Нельзя менять собственную роль');
    if (target.role === 'SUPER_ADMIN') {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Платформенную роль нельзя менять');
    }
    if (target.role === 'TENANT_OWNER' && role !== 'TENANT_OWNER' && target.tenantId) {
      await this.assertNotLastOwner(target.tenantId, 'понижения');
    }
    await db.update(users).set({ role, updatedAt: new Date() }).where(eq(users.id, userId));
    await this.audit('user.role_changed', target.tenantId, userId, { role: target.role }, { role });
    return this.fetchRow(userId);
  }

  async setStatus(userId: string, isActive: boolean, actorId: string): Promise<PlatformUserRow> {
    const target = await this.findUser(userId);
    if (!isActive) {
      if (userId === actorId) throw new AppError(ErrorCode.CONFLICT, 'Нельзя деактивировать себя');
      if (target.role === 'SUPER_ADMIN') {
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'Платформенного администратора нельзя деактивировать');
      }
      if (target.role === 'TENANT_OWNER' && target.tenantId) {
        await this.assertNotLastOwner(target.tenantId, 'деактивации');
      }
    }
    await db.update(users).set({ isActive, updatedAt: new Date() }).where(eq(users.id, userId));
    if (!isActive) await this.tokens.revokeAllForUser(userId); // паритет staff.deactivate
    await this.audit(
      isActive ? 'user.reactivated' : 'user.deactivated',
      target.tenantId,
      userId,
      { isActive: target.isActive },
      { isActive },
    );
    return this.fetchRow(userId);
  }

  /** Владелец для существующего тенанта (паритет owner-ветки POST /platform/tenants). */
  async createOwner(tenantId: string, dto: PlatformOwnerDto): Promise<{ user: PlatformUserRow; temporaryPassword: string | null }> {
    const [tenant] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
    if (!tenant) throw new AppError(ErrorCode.NOT_FOUND, 'Тенант не найден');

    // Занятый email — раньше owner-конфликта: ошибка конкретнее (details.field).
    if ((await db.select({ id: users.id }).from(users).where(eq(users.email, dto.email)).limit(1)).length > 0) {
      throw new AppError(ErrorCode.CONFLICT, 'Email уже зарегистрирован', { field: 'email' });
    }
    const owners = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.tenantId, tenantId), eq(users.role, 'TENANT_OWNER'), eq(users.isActive, true)))
      .limit(1);
    if (owners.length > 0) throw new AppError(ErrorCode.CONFLICT, 'У точки уже есть активный владелец');

    const temporaryPassword = dto.password ? null : randomBytes(12).toString('base64url');
    const [created] = await db
      .insert(users)
      .values({
        email: dto.email,
        name: dto.name,
        role: 'TENANT_OWNER',
        tenantId,
        passwordHash: await this.password.hash(dto.password ?? temporaryPassword ?? ''),
      })
      .returning({ id: users.id });

    await this.audit('owner.created', tenantId, created!.id, null, { role: 'TENANT_OWNER', email: dto.email });
    return { user: await this.fetchRow(created!.id), temporaryPassword };
  }

  /** Кросс-тенантный инвайт персонала — делегируется StaffService.invite. */
  async invite(dto: PlatformStaffInviteDto, actorId: string): Promise<{ code: string; role: string; expiresAt: string }> {
    const [tenant] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, dto.tenantId)).limit(1);
    if (!tenant) throw new AppError(ErrorCode.NOT_FOUND, 'Тенант не найден');
    return this.staff.invite(dto.tenantId, { email: dto.email, phone: dto.phone, role: dto.role }, actorId);
  }

  private async findUser(userId: string): Promise<typeof users.$inferSelect> {
    const [row] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!row) throw new AppError(ErrorCode.NOT_FOUND, 'Пользователь не найден');
    return row;
  }

  private async assertNotLastOwner(tenantId: string, action: string): Promise<void> {
    const owners = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.tenantId, tenantId), eq(users.role, 'TENANT_OWNER'), eq(users.isActive, true)))
      .limit(2);
    if (owners.length <= 1) {
      throw new AppError(ErrorCode.CONFLICT, `Нельзя ${action} последнего владельца точки`);
    }
  }

  private async fetchRow(userId: string): Promise<PlatformUserRow> {
    const [row] = await db
      .select({ user: users, tenantSlug: tenants.slug, tenantName: tenants.name })
      .from(users)
      .leftJoin(tenants, eq(users.tenantId, tenants.id))
      .where(eq(users.id, userId))
      .limit(1);
    if (!row) throw new AppError(ErrorCode.NOT_FOUND, 'Пользователь не найден');
    return toPlatformUserRow(row.user, row.tenantSlug, row.tenantName);
  }

  private async audit(action: string, tenantId: string | null, userId: string, before: unknown, after: unknown): Promise<void> {
    try {
      await recordAudit({
        tenantId,
        userId,
        action,
        entityType: 'user',
        entityId: userId,
        before,
        after,
        requestId: requestContext.requestId() ?? null,
      });
    } catch {
      // Аудит не роняет ответ (образец AuditInterceptor).
    }
  }
}

function toPlatformUserRow(
  user: typeof users.$inferSelect,
  tenantSlug: string | null,
  tenantName: string | null,
): PlatformUserRow {
  return {
    id: user.id,
    email: user.email,
    phone: user.phone,
    name: user.name,
    role: user.role,
    tenantId: user.tenantId,
    tenantSlug,
    tenantName,
    isActive: user.isActive,
    lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
    createdAt: user.createdAt.toISOString(),
  };
}