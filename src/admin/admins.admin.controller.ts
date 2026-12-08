import { randomBytes } from 'node:crypto';

import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { effectivePermissions } from '../common/admin-permissions.js';
import { z } from 'zod';

import { hashPassword, strongPassword } from '../auth/passwords.js';
import { TokensService } from '../auth/tokens.service.js';
import { AuditService } from '../common/audit.service.js';
import {
  type AdminPrincipal,
  AdminApi,
  ClientInfo,
  CurrentAdmin,
  RequirePermissions,
} from '../common/auth-context.js';
import { badRequest, conflict, forbidden, notFound } from '../common/errors.js';
import { paginate, pagination, saudiPhone, searchText, text, uuid } from '../common/schemas.js';
import { riyadhToUtc, utcToRiyadh } from '../common/time.js';
import type { Prisma } from '../generated/prisma/client.js';
import { AdminPermission, AdminStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';

const ALL_PERMISSIONS = Object.values(AdminPermission);
const roleId = z.string().regex(/^[a-z][a-z0-9-]{1,31}$/);

/**
 * Vertical privilege escalation guards:
 *  - you can only grant permissions you hold yourself;
 *  - granting ADMINS (user management) requires holding every permission;
 *  - locked roles (owner) can't be edited or assigned through the API.
 */
function assertCanGrant(actor: AdminPrincipal, perms: readonly AdminPermission[]) {
  if (perms.some((p) => !actor.permissions.includes(p))) throw forbidden('cannot_grant', 'لا يمكنك منح صلاحيات لا تملكينها');
  if (perms.includes('ADMINS') && ALL_PERMISSIONS.some((p) => !actor.permissions.includes(p))) {
    throw forbidden('cannot_grant', 'منح صلاحية إدارة المستخدمين يتطلب صلاحيات كاملة');
  }
}

const rolePermissions = z.array(z.enum(AdminPermission)).max(ALL_PERMISSIONS.length);
const roleCreate = z.strictObject({ label: text(60), permissions: rolePermissions });
const roleUpdate = z.strictObject({
  label: text(60).optional(),
  permissions: rolePermissions.optional(),
});

/** Role names are unique (ignoring case and spaces at the ends). */
async function assertLabelFree(tx: Prisma.TransactionClient, label: string, exceptId?: string) {
  const taken = await tx.adminRole.count({
    where: { label: { equals: label.trim(), mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
  });
  if (taken) throw conflict('role_exists', 'يوجد دور بهذا الاسم');
}

const userCreate = z.strictObject({
  email: z.email().max(254).transform((e) => e.toLowerCase()),
  name: text(80),
  roleId,
  password: strongPassword,
  /** Recovery phone for «نسيت كلمة المرور» (SMS). */
  phone: saudiPhone.optional(),
});
const userUpdate = z.strictObject({
  name: text(80).optional(),
  roleId: roleId.optional(),
  status: z.enum(AdminStatus).optional(),
  /** Clears a temporary lock from failed logins. */
  unlock: z.literal(true).optional(),
  /** Recovery phone; null removes it. Your own goes through PUT /admin/auth/phone (needs your password). */
  phone: saudiPhone.nullable().optional(),
});
const passwordReset = z.strictObject({ password: strongPassword });

const ADMIN_SELECT = {
  id: true,
  email: true,
  phone: true,
  name: true,
  roleId: true,
  status: true,
  lastLoginAt: true,
  lockedUntil: true,
  mfaEnabledAt: true,
  createdAt: true,
} as const;

@AdminApi()
@RequirePermissions('ADMINS')
@Controller('admin')
export class AdminUsersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly tokens: TokensService,
  ) {}

  @Get('roles')
  async roles() {
    const roles = await this.prisma.adminRole.findMany({
      orderBy: { id: 'asc' },
      select: { id: true, label: true, permissions: true, locked: true, _count: { select: { users: true } } },
    });
    return roles.map(({ _count, ...r }) => ({ ...r, permissions: effectivePermissions(r), usersCount: _count.users }));
  }

  /** دور جديد — a name and its permissions (only ones you hold; ADMINS needs full access). */
  @Post('roles')
  createRole(@Body({ schema: roleCreate }) body: z.infer<typeof roleCreate>, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    return this.prisma.$transaction(async (tx) => {
      const permissions = [...new Set(body.permissions)];
      assertCanGrant(admin, permissions);
      const label = body.label.trim();
      await assertLabelFree(tx, label);
      const created = await tx.adminRole.create({
        data: { id: `role-${randomBytes(5).toString('hex')}`, label, permissions },
        select: { id: true, label: true, permissions: true, locked: true },
      });
      await this.audit.log(
        admin,
        { action: 'role_created', area: 'admins', targetType: 'role', targetId: created.id, meta: { label, permissions }, ip: client.ip },
        tx,
      );
      return { ...created, usersCount: 0 };
    });
  }

  /** Deletes a role nobody holds (move its users to another role first). */
  @Delete('roles/:id')
  @RequirePermissions('DELETE_DATA')
  @HttpCode(204)
  async deleteRole(@Param('id', { schema: roleId }) id: string, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    await this.prisma.$transaction(async (tx) => {
      const role = await tx.adminRole.findUnique({ where: { id }, select: { label: true, permissions: true, locked: true, _count: { select: { users: true } } } });
      if (!role) throw notFound();
      if (role.locked) throw forbidden('role_locked', 'لا يمكن حذف هذا الدور');
      assertCanGrant(admin, role.permissions);
      if (role._count.users) throw conflict('role_in_use', 'لا يمكن حذف دور مسند لمستخدمين — انقليهم لدور آخر أولاً');
      await tx.adminRole.delete({ where: { id } });
      await this.audit.log(admin, { action: 'role_deleted', area: 'admins', targetType: 'role', targetId: id, meta: { label: role.label }, ip: client.ip }, tx);
    });
  }

  @Patch('roles/:id')
  updateRole(
    @Param('id', { schema: roleId }) id: string,
    @Body({ schema: roleUpdate }) body: z.infer<typeof roleUpdate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const role = await tx.adminRole.findUnique({ where: { id } });
      if (!role) throw notFound();
      if (role.locked) throw forbidden('role_locked', 'لا يمكن تعديل هذا الدور');
      if (body.label !== undefined) await assertLabelFree(tx, body.label, id);
      const permissions = body.permissions ? [...new Set(body.permissions)] : undefined;
      if (permissions) {
        // Adding OR removing permissions counts: you can't change what you don't hold.
        const changed = ALL_PERMISSIONS.filter((p) => permissions.includes(p) !== role.permissions.includes(p));
        assertCanGrant(admin, changed);
        if (permissions.includes('ADMINS')) assertCanGrant(admin, ['ADMINS']);
      }
      const updated = await tx.adminRole.update({
        where: { id },
        data: { label: body.label?.trim(), permissions },
        select: { id: true, label: true, permissions: true, locked: true },
      });
      await this.audit.log(
        admin,
        { action: 'role_updated', area: 'admins', targetType: 'role', targetId: id, meta: { from: role.permissions, to: updated.permissions }, ip: client.ip },
        tx,
      );
      return updated;
    });
  }

  @Get('users')
  users() {
    return this.prisma.adminUser.findMany({
      orderBy: { createdAt: 'asc' },
      select: { ...ADMIN_SELECT, role: { select: { label: true, permissions: true } } },
    });
  }

  @Post('users')
  async createUser(
    @Body({ schema: userCreate }) body: z.infer<typeof userCreate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    const passwordHash = await hashPassword(body.password);
    return this.prisma.$transaction(async (tx) => {
      const role = await tx.adminRole.findUnique({ where: { id: body.roleId } });
      if (!role) throw badRequest('invalid_role', 'الدور غير موجود');
      if (role.locked) throw forbidden('role_locked', 'لا يمكن إسناد هذا الدور');
      assertCanGrant(admin, role.permissions);
      const user = await tx.adminUser.create({
        data: { email: body.email, phone: body.phone, name: body.name, roleId: role.id, passwordHash },
        select: ADMIN_SELECT,
      });
      await this.audit.log(admin, { action: 'admin_created', area: 'admins', targetType: 'admin', targetId: user.id, meta: { roleId: role.id }, ip: client.ip }, tx);
      return user;
    });
  }

  @Patch('users/:id')
  async updateUser(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: userUpdate }) body: z.infer<typeof userUpdate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    if (id === admin.id && (body.roleId !== undefined || body.status !== undefined || body.unlock || body.phone !== undefined)) {
      throw forbidden('self_change', 'لا يمكنك تعديل دورك أو حالتك');
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const target = await tx.adminUser.findUnique({ where: { id }, include: { role: true } });
      if (!target) throw notFound();
      if (target.role.locked && admin.roleId !== target.roleId) throw forbidden();
      // Managing someone with more power than you is itself an escalation path.
      assertCanGrant(admin, target.role.permissions);
      if (body.roleId && body.roleId !== target.roleId) {
        const role = await tx.adminRole.findUnique({ where: { id: body.roleId } });
        if (!role) throw badRequest('invalid_role', 'الدور غير موجود');
        if (role.locked) throw forbidden('role_locked', 'لا يمكن إسناد هذا الدور');
        assertCanGrant(admin, role.permissions);
      }
      const user = await tx.adminUser.update({
        where: { id },
        data: {
          name: body.name,
          roleId: body.roleId,
          status: body.status,
          phone: body.phone,
          ...(body.unlock ? { failedLogins: 0, lockedUntil: null } : {}),
        },
        select: ADMIN_SELECT,
      });
      // A code already sent to the old number stops working.
      if (body.phone !== undefined && body.phone !== target.phone) {
        await tx.adminPasswordReset.updateMany({ where: { adminId: id, usedAt: null }, data: { usedAt: new Date() } });
      }
      await this.audit.log(admin, { action: 'admin_updated', area: 'admins', targetType: 'admin', targetId: id, meta: body, ip: client.ip }, tx);
      return user;
    });
    if (body.status === 'SUSPENDED') await this.tokens.revokeAll('admin', id, 'suspended');
    return updated;
  }

  /**
   * Sets a new password for another admin (forgotten password) and signs them out everywhere.
   * Your own password goes through the change-password flow, which needs the current one.
   */
  @Post('users/:id/password')
  async resetPassword(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: passwordReset }) body: z.infer<typeof passwordReset>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    if (id === admin.id) throw forbidden('self_change', 'غيّري كلمة مرورك من حسابك');
    const passwordHash = await hashPassword(body.password);
    await this.prisma.$transaction(async (tx) => {
      const target = await tx.adminUser.findUnique({ where: { id }, include: { role: true } });
      if (!target) throw notFound();
      if (target.role.locked && admin.roleId !== target.roleId) throw forbidden();
      assertCanGrant(admin, target.role.permissions);
      await tx.adminUser.update({ where: { id }, data: { passwordHash, failedLogins: 0, lockedUntil: null } });
      await this.audit.log(admin, { action: 'admin_password_reset', area: 'admins', targetType: 'admin', targetId: id, ip: client.ip }, tx);
    });
    await this.tokens.revokeAll('admin', id, 'password_reset');
    return { ok: true };
  }

  /**
   * Turns two-factor off for another admin who lost her authenticator (she re-enrols at next sign-in from حسابي).
   * Same escalation rules as a password reset; all her sessions end.
   */
  @Post('users/:id/mfa/reset')
  async resetMfa(@Param('id', { schema: uuid }) id: string, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    if (id === admin.id) throw forbidden('self_change', 'أوقفي التحقق بخطوتين من حسابك');
    await this.prisma.$transaction(async (tx) => {
      const target = await tx.adminUser.findUnique({ where: { id }, include: { role: true } });
      if (!target) throw notFound();
      if (target.role.locked && admin.roleId !== target.roleId) throw forbidden();
      assertCanGrant(admin, target.role.permissions);
      await tx.adminUser.update({ where: { id }, data: { mfaSecret: null, mfaEnabledAt: null, mfaLastStep: null } });
      await this.audit.log(admin, { action: 'admin_mfa_reset', area: 'admins', targetType: 'admin', targetId: id, ip: client.ip }, tx);
    });
    await this.tokens.revokeAll('admin', id, 'mfa_reset');
    return { ok: true };
  }
}

const auditQuery = pagination.extend({
  area: z.string().regex(/^[a-z_]{1,30}$/).optional(),
  adminId: uuid.optional(),
  /** Matches the action code or the admin's name. */
  q: searchText,
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});

const FAILED_LOGIN_ACTIONS = ['login_failed', 'login_locked', 'login_blocked_locked'];

@AdminApi()
@RequirePermissions('AUDIT_LOG')
@Controller('admin/audit-log')
export class AdminAuditController {
  constructor(private readonly prisma: PrismaService) {}

  /** "عمليات اليوم" and "محاولات دخول فاشلة" (Riyadh day). */
  @Get('stats')
  async stats() {
    const r = utcToRiyadh(new Date());
    const dayStart = riyadhToUtc(r.date, '00:00');
    const [todayCount, failedLoginsToday] = await Promise.all([
      this.prisma.auditLog.count({ where: { createdAt: { gte: dayStart }, action: { notIn: FAILED_LOGIN_ACTIONS } } }),
      this.prisma.auditLog.count({ where: { createdAt: { gte: dayStart }, action: { in: FAILED_LOGIN_ACTIONS } } }),
    ]);
    return { todayCount, failedLoginsToday };
  }

  @Get()
  async list(@Query({ schema: auditQuery }) q: z.infer<typeof auditQuery>) {
    const where: Prisma.AuditLogWhereInput = {
      area: q.area,
      adminId: q.adminId,
      createdAt: { gte: q.from ? new Date(q.from) : undefined, lte: q.to ? new Date(q.to) : undefined },
      ...(q.q
        ? { OR: [{ action: { contains: q.q, mode: 'insensitive' } }, { admin: { name: { contains: q.q, mode: 'insensitive' } } }] }
        : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.auditLog.findMany({
        where,
        ...paginate(q),
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          action: true,
          area: true,
          targetType: true,
          targetId: true,
          meta: true,
          ip: true,
          createdAt: true,
          admin: { select: { id: true, name: true } },
        },
      }),
      this.prisma.auditLog.count({ where }),
    ]);
    return { items, total, page: q.page, pageSize: q.pageSize };
  }
}
