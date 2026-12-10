import { Injectable } from '@nestjs/common';

import { env, isProd, limits } from '../config/env.js';
import type { ClientInfo } from '../common/auth-context.js';
import { hmac, randomDigits, safeEqual } from '../common/crypto.js';
import { badRequest, forbidden, tooMany } from '../common/errors.js';
import { LoyaltyService } from '../loyalty/loyalty.service.js';
import { AdminAlertsService } from '../notifications/admin-alerts.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { hashPassword } from './passwords.js';
import { OTP_UNAVAILABLE, ownsCode, SmsService } from './sms.service.js';
import { TokensService } from './tokens.service.js';

const GENERIC_INVALID = () => badRequest('otp_invalid', 'رمز التحقق غير صحيح أو منتهي');
/** codeHash of a challenge whose code Authentica made and checks (we never see it). */
const PROVIDER_CODE = 'provider';

/**
 * Phone + OTP sign-in (customers and experts).
 * - Same response whether or not the number has an account (User/Account Enumeration).
 * - Per-phone cooldown, hourly caps per phone and per IP, enforced in the DB under an advisory lock (SMS Flooding, races).
 * - Codes from a CSPRNG, stored as a keyed hash, expire in 5 min, max 5 tries each, single use (OTP Brute Force / Replay).
 * - Too many failures across codes locks the phone for an hour (OTP Brute Force across resends).
 * - SMS provider chosen in the dashboard: Authentica makes, sends and checks the code; Taqnyat only delivers a code
 *   made and checked here. The limits above apply either way.
 */
@Injectable()
export class OtpService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sms: SmsService,
    private readonly tokens: TokensService,
    private readonly loyalty: LoyaltyService,
    private readonly alerts: AdminAlertsService,
  ) {}

  /**
   * Finds the account for a verified phone or creates it. A new customer account gets the welcome points
   * (once per user — unique kind+refId), in the same transaction as the account itself.
   */
  private async findOrCreateUser(phone: string) {
    const existing = await this.prisma.user.findUnique({ where: { phone } });
    if (existing) return existing;
    try {
      return await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({ data: { phone } });
        // Sign-up earning methods set by the admin (النقاط والمكافآت).
        await this.loyalty.award(tx, { trigger: 'SIGNUP', userId: user.id, ref: user.id });
        return tx.user.findUniqueOrThrow({ where: { id: user.id } });
      });
    } catch (e) {
      // Same phone verified twice at once: the other request created it.
      const raced = await this.prisma.user.findUnique({ where: { phone } });
      if (raced) return raced;
      throw e;
    }
  }

  private hash = (challengeId: string, code: string) => hmac(env.OTP_HMAC_SECRET, `${challengeId}:${code}`);

  async request(phone: string, client: ClientInfo) {
    const now = Date.now();
    const hourAgo = new Date(now - 3_600_000);
    const channel = await this.sms.channel(phone);
    if (!channel) throw OTP_UNAVAILABLE();
    // Our own code for the console (development) and Taqnyat; Authentica makes its own.
    const codeLength = channel.kind === 'console' ? env.OTP_LENGTH : channel.codeLength;
    const code = ownsCode(channel) ? randomDigits(codeLength) : null;

    const challengeId = await this.prisma.$transaction(async (tx) => {
      // Serialise requests for the same phone (parameterised; hashtext is a pg builtin).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'otp:' + phone}))`;

      const recent = await tx.otpChallenge.findMany({
        where: { phone, createdAt: { gte: hourAgo } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      const last = recent[0];
      if (last && now - last.createdAt.getTime() < limits.otpResendCooldownSec * 1000) {
        throw tooMany('otp_cooldown', 'انتظري قليلاً قبل طلب رمز جديد');
      }
      if (recent.length >= limits.otpMaxPerPhonePerHour) throw tooMany('otp_limit', 'تجاوزتِ عدد المحاولات، حاولي بعد ساعة');
      if (client.ip) {
        const fromIp = await tx.otpChallenge.count({ where: { ip: client.ip, createdAt: { gte: hourAgo } } });
        if (fromIp >= limits.otpMaxPerIpPerHour) throw tooMany('otp_limit', 'تجاوزتِ عدد المحاولات، حاولي بعد ساعة');
      }

      // Older pending codes for this phone stop working once a new one is issued.
      await tx.otpChallenge.updateMany({ where: { phone, consumedAt: null }, data: { consumedAt: new Date() } });
      const challenge = await tx.otpChallenge.create({
        data: { phone, codeHash: 'pending', expiresAt: new Date(now + limits.otpTtlSec * 1000), ip: client.ip },
      });
      await tx.otpChallenge.update({ where: { id: challenge.id }, data: { codeHash: code ? this.hash(challenge.id, code) : PROVIDER_CODE } });
      return challenge.id;
    });

    if (channel.kind === 'dashboard' && code) {
      // رسائل التحقق › «لوحة التحكم» or a test number: no SMS, the code shows in تنبيهات لوحة التحكم.
      try {
        await this.alerts.raise([
          {
            kind: 'otp_code',
            title: `رمز التحقق: ${code}`,
            body: `للجوال ${phone} — صالح ${Math.round(limits.otpTtlSec / 60)} دقائق. (لم تُرسل رسالة SMS)`,
            href: '/alerts',
          },
        ]);
      } catch (e) {
        await this.prisma.otpChallenge.delete({ where: { id: challengeId } }).catch(() => undefined);
        throw e;
      }
    } else if (channel.kind === 'console' && code) {
      await this.sms.deliver(channel, phone, code);
      // Development only (console codes never exist in production): the code also shows in تنبيهات لوحة التحكم.
      if (!isProd) {
        const minutes = Math.round(limits.otpTtlSec / 60);
        this.alerts.fire('dev_otp', async () => [
          {
            kind: 'dev_otp',
            title: `رمز التحقق: ${code}`,
            body: `للجوال ${phone} — صالح ${minutes} دقائق. (وضع التطوير فقط: لا يوجد مفتاح SMS)`,
            href: '/alerts',
          },
        ]);
      }
    } else {
      try {
        await this.sms.deliver(channel, phone, code);
      } catch (e) {
        // Nothing was sent: drop the challenge so she can ask again right away (no cooldown for a failed send).
        await this.prisma.otpChallenge.delete({ where: { id: challengeId } }).catch(() => undefined);
        throw e;
      }
    }
    return {
      sent: true,
      resendInSec: limits.otpResendCooldownSec,
      expiresInSec: limits.otpTtlSec,
      codeLength,
      // Console codes only: never in production (refused by config validation), never a code that went out by SMS.
      ...(env.OTP_DEV_ECHO && !isProd && channel.kind === 'console' && code ? { devCode: code } : {}),
    };
  }

  async verify(phone: string, code: string, client: ClientInfo) {
    await this.consumeCode(phone, code);
    const user = await this.findOrCreateUser(phone);
    return this.signIn(user, client);
  }

  /**
   * «نسيت كلمة المرور» (expert sign-in): the SMS code proves the number, then the new password replaces the old one,
   * every other session ends and she is signed in. Only for an existing account — never creates one.
   */
  async resetPassword(phone: string, code: string, newPassword: string, client: ClientInfo) {
    await this.consumeCode(phone, code);
    const user = await this.prisma.user.findUnique({ where: { phone } });
    if (!user) throw badRequest('no_account', 'لا يوجد حساب بهذا الرقم — سجّلي كخبيرة أولاً');
    if (user.status !== 'ACTIVE') throw forbidden('account_blocked', 'تم إيقاف الحساب، تواصلي مع الدعم');
    const passwordHash = await hashPassword(newPassword);
    await this.prisma.user.update({ where: { id: user.id }, data: { passwordHash, passwordFailures: 0, passwordLockedUntil: null } });
    await this.tokens.revokeAll('user', user.id, 'password_reset');
    return this.signIn(user, client);
  }

  /** Session + the same body as every user sign-in (OTP, password, reset). */
  async signIn(user: { id: string; role: string; firstName: string | null; status: string }, client: ClientInfo) {
    if (user.status !== 'ACTIVE') throw forbidden('account_blocked', 'تم إيقاف الحساب، تواصلي مع الدعم');
    const tokens = await this.tokens.startSession('user', user.id, client);
    return {
      ...tokens,
      user: { id: user.id, role: user.role, firstName: user.firstName, needsProfile: !user.firstName },
    };
  }

  /** Checks and uses up the latest code for this phone (throws when wrong, expired or locked). */
  private async consumeCode(phone: string, code: string) {
    const hourAgo = new Date(Date.now() - 3_600_000);
    const failures = await this.prisma.otpChallenge.aggregate({
      where: { phone, createdAt: { gte: hourAgo } },
      _sum: { attempts: true },
    });
    if ((failures._sum.attempts ?? 0) >= limits.otpMaxFailuresPerHour) {
      throw tooMany('otp_locked', 'تم إيقاف التحقق مؤقتاً، حاولي بعد ساعة');
    }

    const challenge = await this.prisma.otpChallenge.findFirst({
      where: { phone, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (!challenge) throw GENERIC_INVALID();

    // Count the attempt BEFORE comparing, atomically — parallel guesses can't exceed the limit.
    const counted = await this.prisma.otpChallenge.updateMany({
      where: { id: challenge.id, consumedAt: null, attempts: { lt: limits.otpMaxAttempts } },
      data: { attempts: { increment: 1 } },
    });
    if (counted.count !== 1) throw GENERIC_INVALID();
    const right =
      challenge.codeHash === PROVIDER_CODE ? await this.sms.check(phone, code) : safeEqual(this.hash(challenge.id, code), challenge.codeHash);
    if (!right) throw GENERIC_INVALID();

    // Single use: consume with compare-and-set.
    const consumed = await this.prisma.otpChallenge.updateMany({
      where: { id: challenge.id, consumedAt: null },
      data: { consumedAt: new Date(), attempts: 0 },
    });
    if (consumed.count !== 1) throw GENERIC_INVALID();
  }
}
