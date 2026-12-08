import { Injectable } from '@nestjs/common';
import { effectivePermissions } from '../common/admin-permissions.js';
import { errors as joseErrors, jwtVerify, SignJWT } from 'jose';

import { env, limits } from '../config/env.js';
import type { AdminPrincipal, ClientInfo } from '../common/auth-context.js';
import { AuditService } from '../common/audit.service.js';
import { decrypt, encrypt, hmac, randomToken } from '../common/crypto.js';
import { badRequest, conflict, unauthorized } from '../common/errors.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { dummyVerify, hashPassword, verifyPassword } from './passwords.js';
import { TokensService } from './tokens.service.js';
import { newTotpSecret, otpauthUri, verifyTotp } from './totp.js';

const INVALID = () => unauthorized('invalid_credentials', 'بيانات الدخول غير صحيحة أو الحساب مقفل مؤقتاً');

const MFA_AUD = 'hawaa-admin-mfa';
const MFA_TICKET_SECONDS = 300;
/** Derived from the admin secret for this one purpose (key separation from access tokens). */
const MFA_KEY = new TextEncoder().encode(hmac(env.ADMIN_JWT_ACCESS_SECRET, 'admin-mfa-ticket'));

/**
 * Admin dashboard sign-in (email + password).
 * - One generic error for unknown email / wrong password / locked / suspended (Account Enumeration),
 *   with a dummy hash check so timing matches too.
 * - Account lockout after 5 failures for 15 min (Brute Force, Credential Stuffing, Password Spraying),
 *   on top of the per-IP throttle on the route.
 */
@Injectable()
export class AdminAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokensService,
    private readonly audit: AuditService,
  ) {}

  async login(email: string, password: string, client: ClientInfo) {
    const admin = await this.prisma.adminUser.findUnique({ where: { email }, include: { role: true } });
    if (!admin) {
      await dummyVerify(password);
      throw INVALID();
    }
    const now = new Date();
    if (admin.lockedUntil && admin.lockedUntil > now) {
      await dummyVerify(password);
      await this.audit.log(null, { action: 'login_blocked_locked', area: 'auth', targetType: 'admin', targetId: admin.id, ip: client.ip });
      throw INVALID();
    }

    const ok = await verifyPassword(admin.passwordHash, password);
    if (!ok || admin.status !== 'ACTIVE') {
      const failed = admin.failedLogins + 1;
      const lock = failed >= limits.adminMaxFailedLogins;
      await this.prisma.adminUser.update({
        where: { id: admin.id },
        data: lock
          ? { failedLogins: 0, lockedUntil: new Date(now.getTime() + limits.adminLockMinutes * 60_000) }
          : { failedLogins: failed },
      });
      await this.audit.log(null, { action: lock ? 'login_locked' : 'login_failed', area: 'auth', targetType: 'admin', targetId: admin.id, ip: client.ip });
      throw INVALID();
    }

    // Two-factor on → the password alone opens nothing: a 5-minute ticket for the authenticator step.
    if (admin.mfaEnabledAt && admin.mfaSecret) {
      await this.audit.log(null, { action: 'login_password_ok_mfa_pending', area: 'auth', targetType: 'admin', targetId: admin.id, ip: client.ip });
      return { mfaRequired: true as const, mfaTicket: await this.signTicket(admin.id) };
    }
    return this.finishLogin(admin.id, client, 'login');
  }

  /** Step 2 — the 6-digit code from the authenticator app. Wrong codes count toward the same lockout as passwords. */
  async loginMfa(ticket: string, code: string, client: ClientInfo) {
    const adminId = await this.verifyTicket(ticket);
    if (!adminId) throw unauthorized('mfa_ticket_invalid', 'انتهت مهلة التحقق، سجّلي الدخول من جديد');
    const admin = await this.prisma.adminUser.findUnique({ where: { id: adminId } });
    const now = new Date();
    if (!admin || admin.status !== 'ACTIVE' || !admin.mfaEnabledAt || !admin.mfaSecret || (admin.lockedUntil && admin.lockedUntil > now)) {
      throw INVALID();
    }
    const step = verifyTotp(decrypt(admin.mfaSecret), code, admin.mfaLastStep);
    if (step === null) {
      await this.recordFailure(admin.id, admin.failedLogins, now, client, 'login_mfa_failed');
      throw unauthorized('invalid_mfa_code', 'رمز التحقق غير صحيح');
    }
    // Compare-and-set on the last step: two requests with the same code → only one signs in.
    const used = await this.prisma.adminUser.updateMany({
      where: { id: admin.id, OR: [{ mfaLastStep: null }, { mfaLastStep: { lt: step } }] },
      data: { mfaLastStep: step },
    });
    if (used.count !== 1) throw unauthorized('invalid_mfa_code', 'رمز التحقق غير صحيح');
    return this.finishLogin(admin.id, client, 'login_mfa');
  }

  // ── Enrolment (signed-in admin, for her own account) ──────────────────────────

  /** Starts (or restarts) enrolment: a fresh secret, not active until confirmed with a code. */
  async mfaSetup(principal: AdminPrincipal) {
    const admin = await this.prisma.adminUser.findUniqueOrThrow({ where: { id: principal.id }, select: { email: true, mfaEnabledAt: true } });
    if (admin.mfaEnabledAt) throw conflict('mfa_already_enabled', 'التحقق بخطوتين مفعّل بالفعل');
    const secret = newTotpSecret();
    await this.prisma.adminUser.update({ where: { id: principal.id }, data: { mfaSecret: encrypt(secret), mfaLastStep: null } });
    return { secret, otpauthUri: otpauthUri(secret, admin.email) };
  }

  async mfaEnable(principal: AdminPrincipal, code: string, client: ClientInfo) {
    const admin = await this.prisma.adminUser.findUniqueOrThrow({ where: { id: principal.id } });
    if (admin.mfaEnabledAt) throw conflict('mfa_already_enabled', 'التحقق بخطوتين مفعّل بالفعل');
    if (!admin.mfaSecret) throw badRequest('mfa_not_setup', 'ابدئي الإعداد أولاً');
    const step = verifyTotp(decrypt(admin.mfaSecret), code, null);
    if (step === null) throw badRequest('invalid_mfa_code', 'رمز التحقق غير صحيح — تأكدي من وقت الجوال');
    await this.prisma.adminUser.update({ where: { id: admin.id }, data: { mfaEnabledAt: new Date(), mfaLastStep: step } });
    // Other sessions were opened with the password only → end them.
    await this.prisma.session.updateMany({
      where: { adminId: admin.id, revokedAt: null, id: { not: principal.sessionId } },
      data: { revokedAt: new Date(), revokeReason: 'mfa_enabled' },
    });
    await this.audit.log(principal, { action: 'mfa_enabled', area: 'auth', ip: client.ip });
  }

  /** Turning it off needs the password AND a current code (a stolen session alone can't do it). */
  async mfaDisable(principal: AdminPrincipal, password: string, code: string, client: ClientInfo) {
    const admin = await this.prisma.adminUser.findUniqueOrThrow({ where: { id: principal.id } });
    if (!admin.mfaEnabledAt || !admin.mfaSecret) throw badRequest('mfa_not_enabled', 'التحقق بخطوتين غير مفعّل');
    if (!(await verifyPassword(admin.passwordHash, password))) throw badRequest('wrong_password', 'كلمة المرور غير صحيحة');
    if (verifyTotp(decrypt(admin.mfaSecret), code, admin.mfaLastStep) === null) throw badRequest('invalid_mfa_code', 'رمز التحقق غير صحيح');
    await this.prisma.adminUser.update({ where: { id: admin.id }, data: { mfaSecret: null, mfaEnabledAt: null, mfaLastStep: null } });
    await this.audit.log(principal, { action: 'mfa_disabled', area: 'auth', ip: client.ip });
  }

  // ── helpers ──────────────────────────────────────────────────────────────────

  private async finishLogin(adminId: string, client: ClientInfo, action: string) {
    const admin = await this.prisma.adminUser.update({
      where: { id: adminId },
      data: { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() },
      include: { role: true },
    });
    await this.audit.log({ kind: 'admin', id: admin.id, roleId: admin.roleId, permissions: effectivePermissions(admin.role), sessionId: '' }, {
      action,
      area: 'auth',
      ip: client.ip,
    });
    const tokens = await this.tokens.startSession('admin', admin.id, client);
    return {
      mfaRequired: false as const,
      ...tokens,
      admin: { id: admin.id, name: admin.name, email: admin.email, role: admin.role.id, permissions: effectivePermissions(admin.role) },
    };
  }

  private async recordFailure(adminId: string, failedLogins: number, now: Date, client: ClientInfo, action: string) {
    const failed = failedLogins + 1;
    const lock = failed >= limits.adminMaxFailedLogins;
    await this.prisma.adminUser.update({
      where: { id: adminId },
      data: lock ? { failedLogins: 0, lockedUntil: new Date(now.getTime() + limits.adminLockMinutes * 60_000) } : { failedLogins: failed },
    });
    await this.audit.log(null, { action: lock ? 'login_locked' : action, area: 'auth', targetType: 'admin', targetId: adminId, ip: client.ip });
  }

  /** Short-lived ticket between the password and the code steps. Own key + audience → never usable as an access token. */
  private signTicket(adminId: string) {
    return new SignJWT({})
      .setProtectedHeader({ alg: 'HS256', typ: 'mfa+jwt' })
      .setIssuer('hawaa-api')
      .setAudience(MFA_AUD)
      .setSubject(adminId)
      .setIssuedAt()
      .setExpirationTime(`${MFA_TICKET_SECONDS}s`)
      .setJti(randomToken().slice(0, 22))
      .sign(MFA_KEY);
  }

  private async verifyTicket(ticket: string) {
    if (ticket.length > 1024 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(ticket)) return null;
    try {
      const { payload } = await jwtVerify(ticket, MFA_KEY, {
        algorithms: ['HS256'],
        issuer: 'hawaa-api',
        audience: MFA_AUD,
        typ: 'mfa+jwt',
        maxTokenAge: MFA_TICKET_SECONDS + 5,
        requiredClaims: ['sub', 'exp', 'iat', 'jti'],
      });
      return typeof payload.sub === 'string' ? payload.sub : null;
    } catch (e) {
      if (!(e instanceof joseErrors.JOSEError)) throw e;
      return null;
    }
  }

  async changePassword(principal: AdminPrincipal, current: string, next: string, client: ClientInfo) {
    const admin = await this.prisma.adminUser.findUniqueOrThrow({ where: { id: principal.id } });
    if (!(await verifyPassword(admin.passwordHash, current))) throw badRequest('wrong_password', 'كلمة المرور الحالية غير صحيحة');
    if (current === next || next.toLowerCase().includes(admin.email.split('@')[0].toLowerCase())) {
      throw badRequest('weak_password', 'اختاري كلمة مرور جديدة مختلفة');
    }
    await this.prisma.adminUser.update({ where: { id: admin.id }, data: { passwordHash: await hashPassword(next) } });
    // Every other session ends; the current one stays.
    await this.prisma.session.updateMany({
      where: { adminId: admin.id, revokedAt: null, id: { not: principal.sessionId } },
      data: { revokedAt: new Date(), revokeReason: 'password_changed' },
    });
    await this.audit.log(principal, { action: 'password_changed', area: 'auth', ip: client.ip });
  }

  /** Recovery phone for «نسيت كلمة المرور». Current password required; null removes it. */
  async setRecoveryPhone(principal: AdminPrincipal, password: string, phone: string | null, client: ClientInfo) {
    const admin = await this.prisma.adminUser.findUniqueOrThrow({ where: { id: principal.id } });
    if (!(await verifyPassword(admin.passwordHash, password))) throw badRequest('wrong_password', 'كلمة المرور غير صحيحة');
    if (phone) {
      const taken = await this.prisma.adminUser.findFirst({ where: { phone, id: { not: admin.id } }, select: { id: true } });
      if (taken) throw conflict('phone_taken', 'هذا الرقم مسجّل لمستخدم آخر');
    }
    await this.prisma.adminUser.update({ where: { id: admin.id }, data: { phone } });
    // Any code already sent to the old number stops working.
    await this.prisma.adminPasswordReset.updateMany({ where: { adminId: admin.id, usedAt: null }, data: { usedAt: new Date() } });
    await this.audit.log(principal, { action: phone ? 'recovery_phone_set' : 'recovery_phone_removed', area: 'auth', ip: client.ip });
  }
}
