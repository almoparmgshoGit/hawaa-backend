import { Injectable, Logger } from '@nestjs/common';

import type { ClientInfo } from '../common/auth-context.js';
import { AuditService } from '../common/audit.service.js';
import { hmac, randomDigits, randomToken, safeEqual } from '../common/crypto.js';
import { badRequest } from '../common/errors.js';
import { env, limits } from '../config/env.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { hashPassword } from './passwords.js';
import { ownsCode, SmsService } from './sms.service.js';

/** Own keys for this one purpose (key separation from refresh tokens and app OTPs). */
const TICKET_KEY = hmac(env.REFRESH_TOKEN_PEPPER, 'admin-password-reset-ticket');
const CODE_KEY = hmac(env.OTP_HMAC_SECRET, 'admin-password-reset-code');
const hashTicket = (ticket: string) => hmac(TICKET_KEY, ticket);
const hashCode = (id: string, code: string) => hmac(CODE_KEY, `${id}:${code}`);
/** Console codes (development). With an SMS provider the dashboard's code length is used. */
export const RESET_CODE_LENGTH = 6;
/** codeHash of a reset whose code Authentica made and checks. */
const PROVIDER_CODE = 'provider';

const INVALID = () => badRequest('reset_code_invalid', 'رمز التحقق غير صحيح أو منتهي — اطلبي رمزاً جديداً');

export type ResetIdentifier = { email: string } | { phone: string };

/**
 * «نسيت كلمة المرور» for dashboard admins, by SMS to the phone saved on the admin account.
 * - Step 1 answers the same way (a ticket) whether or not the account exists / has a phone / is rate-limited
 *   (Account Enumeration). Unknown → a random ticket that matches nothing.
 * - The code is bound to the ticket, which only the browser that asked holds (httpOnly cookie): someone who
 *   receives the SMS by mistake can't use it, and guessing needs both.
 * - Authentica (dashboard) makes, sends and checks the code. Taqnyat only delivers a code made here (CSPRNG);
 *   with no provider set up (development only) 6 digits are printed to the console. Either way: keyed hashes only, 10 min, 5 tries counted atomically before comparing, single use
 *   (compare-and-set), a new code cancels older ones, ≥ 60 s between codes and ≤ 3 per hour per account.
 * - Success unlocks the account and ends EVERY session. Two-factor stays on (the authenticator is still needed).
 */
@Injectable()
export class AdminPasswordResetService {
  private readonly logger = new Logger('AdminPasswordReset');

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly sms: SmsService,
  ) {}

  async request(who: ResetIdentifier, client: ClientInfo) {
    const ticket = randomToken();
    // Decided before looking the account up: the answer is the same for every identifier.
    const sms = await this.sms.channel();
    // «لوحة التحكم» mode: a reset code must never show in the dashboard (another admin could take the account).
    const channel = sms?.kind === 'dashboard' ? null : sms;
    const codeLength = !channel || channel.kind === 'console' ? RESET_CODE_LENGTH : channel.codeLength;
    const answer = { ticket, expiresInSec: limits.adminResetTtlMinutes * 60, resendInSec: limits.adminResetCooldownSec, codeLength };
    if (!channel) {
      this.logger.error('Password reset requested but no SMS provider sends messages (dashboard → إعدادات المنصة → رسائل التحقق)');
      return answer;
    }

    const admin = await this.prisma.adminUser.findUnique({
      where: 'email' in who ? { email: who.email } : { phone: who.phone },
      select: { id: true, phone: true, status: true },
    });
    if (!admin || admin.status !== 'ACTIVE' || !admin.phone) return answer;
    const phone = admin.phone;

    const code = ownsCode(channel) ? randomDigits(codeLength) : null;
    const issued = await this.prisma.$transaction(async (tx) => {
      // Serialise requests for the same account (cooldown + hourly cap can't be raced).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'admin-reset:' + admin.id}))`;
      const now = Date.now();
      const recent = await tx.adminPasswordReset.findMany({
        where: { adminId: admin.id, createdAt: { gt: new Date(now - 3_600_000) } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      const tooSoon = recent[0] && now - recent[0].createdAt.getTime() < limits.adminResetCooldownSec * 1000;
      if (tooSoon || recent.length >= limits.adminResetMaxPerHour) {
        await this.audit.log(null, { action: 'password_reset_rate_limited', area: 'auth', targetType: 'admin', targetId: admin.id, ip: client.ip }, tx);
        return false;
      }
      // Only the newest code works.
      await tx.adminPasswordReset.updateMany({ where: { adminId: admin.id, usedAt: null }, data: { usedAt: new Date(now) } });
      const row = await tx.adminPasswordReset.create({
        data: {
          adminId: admin.id,
          tokenHash: hashTicket(ticket),
          codeHash: 'pending',
          expiresAt: new Date(now + limits.adminResetTtlMinutes * 60_000),
          ip: client.ip,
        },
      });
      await tx.adminPasswordReset.update({ where: { id: row.id }, data: { codeHash: code ? hashCode(row.id, code) : PROVIDER_CODE } });
      await this.audit.log(null, { action: 'password_reset_requested', area: 'auth', targetType: 'admin', targetId: admin.id, ip: client.ip }, tx);
      return true;
    });

    if (issued) {
      // In the background: response time must not reveal that an SMS went out.
      void this.sms
        .deliver(channel, phone, code)
        .catch((e: unknown) => this.logger.error(`reset SMS for admin ${admin.id} failed: ${e instanceof Error ? e.message : String(e)}`));
    }
    return answer;
  }

  async reset(ticket: string, code: string, newPassword: string, client: ClientInfo) {
    const reset = await this.prisma.adminPasswordReset.findUnique({
      where: { tokenHash: hashTicket(ticket) },
      include: { admin: { select: { id: true, email: true, phone: true, status: true } } },
    });
    if (!reset || reset.usedAt || reset.expiresAt <= new Date() || reset.admin.status !== 'ACTIVE') throw INVALID();

    // Count the try BEFORE comparing, atomically — parallel guesses can't exceed the limit.
    const counted = await this.prisma.adminPasswordReset.updateMany({
      where: { id: reset.id, usedAt: null, attempts: { lt: limits.adminResetMaxAttempts } },
      data: { attempts: { increment: 1 } },
    });
    if (counted.count !== 1) throw INVALID();
    const right =
      reset.codeHash === PROVIDER_CODE
        ? !!reset.admin.phone && (await this.sms.check(reset.admin.phone, code))
        : safeEqual(hashCode(reset.id, code), reset.codeHash);
    if (!right) {
      await this.audit.log(null, { action: 'password_reset_code_failed', area: 'auth', targetType: 'admin', targetId: reset.adminId, ip: client.ip });
      throw INVALID();
    }

    const admin = reset.admin;
    if (newPassword.toLowerCase().includes(admin.email.split('@')[0].toLowerCase())) {
      throw badRequest('weak_password', 'كلمة المرور لا يجب أن تحتوي على اسم البريد');
    }
    const passwordHash = await hashPassword(newPassword);
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      // Single use: two submits with the same code → only one wins.
      const used = await tx.adminPasswordReset.updateMany({ where: { id: reset.id, usedAt: null, expiresAt: { gt: now } }, data: { usedAt: now } });
      if (used.count !== 1) throw INVALID();
      await tx.adminUser.update({ where: { id: admin.id }, data: { passwordHash, failedLogins: 0, lockedUntil: null } });
      await tx.adminPasswordReset.updateMany({ where: { adminId: admin.id, usedAt: null }, data: { usedAt: now } });
      await tx.session.updateMany({ where: { adminId: admin.id, revokedAt: null }, data: { revokedAt: now, revokeReason: 'password_reset' } });
      await this.audit.log(null, { action: 'password_reset_completed', area: 'auth', targetType: 'admin', targetId: admin.id, ip: client.ip }, tx);
    });
  }
}
