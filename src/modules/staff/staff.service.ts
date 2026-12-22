/**
 * Управление персоналом тенанта (R1.3a): приглашение по коду (роль НЕ OWNER),
 * принятие с паролем, смена роли, де-/реактивация + гашение refresh-семей.
 * Tenant-scoped: id тенанта всегда из CurrentTenant (middleware/guard).
 */
import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { db } from '../../database/connection';
import { users, type userRoleEnum } from '../../database/schema/public/users';
import { staffInvites } from '../../database/schema/public/staff-invites';
import { AppError, ErrorCode } from '../../common/errors/app-error';
import { recordAudit } from '../../common/interceptors/audit.interceptor';
import { requestContext } from '../../common/context/request-context';
import { PasswordService } from '../auth/password.service';
import { TokensService } from '../auth/tokens.service';
import { generateInviteCode, hashInviteCode, STAFF_INVITE_TTL_MS, verifyInviteHash } from '../auth/staff-invite-code';
import type { StaffAcceptDto, StaffInviteDto } from './dto/staff.dto';

type Role = (typeof userRoleEnum.enumValues)[number];
const INVITE_ROLES: readonly Role[] = ['MANAGER', 'STAFF', 'COURIER'];

export interface StaffRow {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  role: Role;
  isActive: boolean;
  createdAt: string;
}

export interface StaffInviteResult {
  /** Код для ссылки приглашения (مش فقط создателю). */
  code: string;
  role: Role;
  expiresAt: string;
}

function staffRow(row: typeof users.$inferSelect): StaffRow {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    role: row.role,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
  };
}

async function audit(action: string, tenantId: string, userId: string, before: unknown, after: unknown): Promise<void> {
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

@Injectable()
export class StaffService {
  constructor(
    private readonly password: PasswordService,
    private readonly tokens: TokensService,
  ) {}

  async list(tenantId: string): Promise<StaffRow[]> {
    const rows = await db
      .select()
      .from(users)
      .where(eq(users.tenantId, tenantId))
      .orderBy(desc(users.createdAt));
    return rows.map(staffRow);
  }

  async invite(tenantId: string, dto: StaffInviteDto, invitedBy: string): Promise<StaffInviteResult> {
    // Глобальная уникальность email/phone: занятый контакт не приглашаем.
    if (dto.email && (await db.select({ id: users.id }).from(users).where(eq(users.email, dto.email)).limit(1)).length) {
      throw new AppError(ErrorCode.CONFLICT, 'Email уже зарегистрирован', { field: 'email' });
    }
    if (dto.phone && (await db.select({ id: users.id }).from(users).where(eq(users.phone, dto.phone)).limit(1)).length) {
      throw new AppError(ErrorCode.CONFLICT, 'Телефон уже зарегистрирован', { field: 'phone' });
    }
    const code = generateInviteCode();
    const salt = randomUUID().replace(/-/g, '');
    const expiresAt = new Date(Date.now() + STAFF_INVITE_TTL_MS);
    await db.insert(staffInvites).values({
      tenantId,
      email: dto.email ?? null,
      phone: dto.phone ?? null,
      role: dto.role,
      codeHash: hashInviteCode(code, salt),
      codeSalt: salt,
      expiresAt,
      invitedBy,
    });
    await audit('staff.invited', tenantId, invitedBy, null, { role: dto.role, email: dto.email ?? null, phone: dto.phone ?? null });
    return { code, role: dto.role, expiresAt: expiresAt.toISOString() };
  }

  async accept(tenantId: string, dto: StaffAcceptDto): Promise<StaffRow> {
    const now = new Date();
    // S15: поиск по ВСЕМ активным инвайтам тенанта (непотраченные + неистёкшие),
    // раньше — только последние 20 по createdAt: при 20+ свежих инвайтах старый
    // инвайт невозможно было принять. Хеш кода — sha256 (дёшево), полный
    // скан безопасен; истёкшие отсекаются в SQL (не тратим verify впустую).
    const rows = await db
      .select()
      .from(staffInvites)
      .where(
        and(
          eq(staffInvites.tenantId, tenantId),
          isNull(staffInvites.consumedAt),
          gt(staffInvites.expiresAt, now),
        ),
      );
    const invite = rows.find((row) => verifyInviteHash(dto.code, row.codeSalt, row.codeHash));
    if (!invite || invite.expiresAt.getTime() <= now.getTime()) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Инвайт недействителен или истёк');
    }
    if (!INVITE_ROLES.includes(invite.role as Role)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Эта роль не выдаётся по инвайту');
    }
    if (invite.email && (await db.select({ id: users.id }).from(users).where(eq(users.email, invite.email)).limit(1)).length) {
      throw new AppError(ErrorCode.CONFLICT, 'Email уже зарегистрирован', { field: 'email' });
    }
    if (invite.phone && (await db.select({ id: users.id }).from(users).where(eq(users.phone, invite.phone)).limit(1)).length) {
      throw new AppError(ErrorCode.CONFLICT, 'Телефон уже зарегистрирован', { field: 'phone' });
    }
    const consumed = await db
      .update(staffInvites)
      .set({ consumedAt: now })
      .where(and(eq(staffInvites.id, invite.id), isNull(staffInvites.consumedAt)))
      .returning({ id: staffInvites.id });
    if (consumed.length === 0) throw new AppError(ErrorCode.VALIDATION_ERROR, 'Инвайт уже использован');

    const [created] = await db
      .insert(users)
      .values({
        tenantId,
        email: invite.email,
        phone: invite.phone,
        name: dto.name.trim(),
        role: invite.role as Role,
        passwordHash: await this.password.hash(dto.password),
      })
      .returning();
    await audit('staff.accepted', tenantId, created!.id, null, { role: created!.role });
    return staffRow(created!);
  }

  async changeRole(tenantId: string, userId: string, role: Role): Promise<StaffRow> {
    const target = await this.findStaff(tenantId, userId);
    if (role === 'SUPER_ADMIN') throw new AppError(ErrorCode.VALIDATION_ERROR, 'Платформенную роль нельзя выдать в тенанте');
    if (target.role === 'TENANT_OWNER' && role !== 'TENANT_OWNER') {
      const owners = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.tenantId, tenantId), eq(users.role, 'TENANT_OWNER'), eq(users.isActive, true)))
        .limit(2);
      if (owners.length <= 1) throw new AppError(ErrorCode.CONFLICT, 'Нельзя понизить последнего владельца точки');
    }
    const [updated] = await db.update(users).set({ role, updatedAt: new Date() }).where(eq(users.id, userId)).returning();
    await audit('staff.role_changed', tenantId, userId, { role: target.role }, { role });
    return staffRow(updated!);
  }

  async setActive(tenantId: string, userId: string, active: boolean, actorId: string): Promise<StaffRow> {
    const target = await this.findStaff(tenantId, userId);
    if (!active) {
      if (userId === actorId) throw new AppError(ErrorCode.CONFLICT, 'Нельзя деактивировать себя');
      if (target.role === 'TENANT_OWNER') {
        const owners = await db
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.tenantId, tenantId), eq(users.role, 'TENANT_OWNER'), eq(users.isActive, true)))
          .limit(2);
        if (owners.length <= 1) throw new AppError(ErrorCode.CONFLICT, 'Нельзя деактивировать последнего владельца точки');
      }
    }
    const [updated] = await db
      .update(users)
      .set({ isActive: active, updatedAt: new Date() })
      .where(eq(users.id, userId))
      .returning();
    if (!active) await this.tokens.revokeAllForUser(userId); // деактивация гасит refresh-семьи
    await audit(active ? 'staff.reactivated' : 'staff.deactivated', tenantId, userId, { isActive: target.isActive }, { isActive: active });
    return staffRow(updated!);
  }

  private async findStaff(tenantId: string, userId: string): Promise<typeof users.$inferSelect> {
    const [row] = await db.select().from(users).where(and(eq(users.id, userId), eq(users.tenantId, tenantId))).limit(1);
    if (!row) throw new AppError(ErrorCode.NOT_FOUND, 'Сотрудник не найден');
    return row;
  }
}
