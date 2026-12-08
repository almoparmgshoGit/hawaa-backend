import { Global, Injectable, Logger, Module, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';

import { badRequest } from '../common/errors.js';
import { randomInt } from 'node:crypto';

import type { EarnRule, PlatformSettings, Prisma, Referral } from '../generated/prisma/client.js';
import type { PointsKind } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { periodKey, periodStart } from './conditions.js';
import { conditionsOf, describeRule, type EarnEvent, pointsForRule } from './earn-rules.js';

type Db = PrismaService | Prisma.TransactionClient;
type Tx = Prisma.TransactionClient;

/** Invite codes: no 0/O/1/I/L confusion. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
/** A friend's app code can be entered during her first 30 days (and before her first booking). */
const APP_CODE_WINDOW_DAYS = 30;

/** Kinds that add a lot (positive points). */
type EarnKind = Extract<PointsKind, 'REWARD' | 'REDEEM_REFUND' | 'ADJUSTMENT'>;

const addMonths = (d: Date, months: number) => {
  const out = new Date(d);
  out.setUTCMonth(out.getUTCMonth() + months);
  return out;
};

/** Lots that can still be spent: unspent and not expired. */
const liveLots = (userId: string, now: Date): Prisma.PointsTxnWhereInput => ({
  userId,
  remaining: { gt: 0 },
  OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
});

/**
 * Loyalty points ledger (النقاط). Every change goes through here, inside the caller's transaction:
 *  - the customer's User row is locked (FOR UPDATE) first → concurrent earn/spend for one customer are serialised;
 *  - each event has a unique (kind, refId) → a retried completion / review / cancellation never pays twice;
 *  - positive rows are lots with `remaining` + `expiresAt`; spending takes the soonest-expiring lots first;
 *  - User.loyaltyPoints = SUM(remaining) (DB CHECKs keep both ≥ 0).
 * Rules (earn rate, redemption value, limits, rewards) come from PlatformSettings — never from the client.
 */
@Injectable()
export class LoyaltyService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Loyalty');
  private sweeper?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  onModuleInit() {
    this.sweeper = setInterval(() => {
      this.expireDue().catch((e: Error) => this.logger.error(`expireDue failed: ${e.message}`));
    }, 60 * 60_000);
    this.sweeper.unref();
  }

  onModuleDestroy() {
    clearInterval(this.sweeper);
  }

  // ───────────── Rules ─────────────

  /**
   * Applies every active earning method (EarnRule, defined by the admin) to an event, inside the caller's transaction.
   * Each (rule, event) pays once — refId "<ruleId>:<event ref>" is unique. Returns the points granted.
   */
  async award(tx: Tx, e: EarnEvent, s?: PlatformSettings) {
    const settings = s ?? (await this.settings.get());
    if (!settings.loyaltyEnabled) return 0;
    const rules = await tx.earnRule.findMany({ where: { trigger: e.trigger, enabled: true, deletedAt: null } });
    let total = 0;
    for (const rule of rules) {
      const points = pointsForRule(rule, e);
      if (points <= 0) continue;
      if (!(await this.passesHistory(tx, rule, e.userId, points, { completedCount: e.completedCount }))) continue;
      const granted = await this.earn(
        tx,
        { userId: e.userId, kind: 'REWARD', points, refId: `${rule.id}:${e.ref}`, bookingId: e.bookingId, ruleId: rule.id, note: rule.name },
        settings,
      );
      if (granted) total += points;
    }
    return total;
  }

  /**
   * The conditions that need the database: customer age / history, per-customer limit, total grants and points budget.
   * `grantPrefix` narrows grant counting to one side of a referral (the inviter's rows).
   */
  private async passesHistory(
    tx: Tx,
    rule: EarnRule,
    userId: string,
    points: number,
    ctx: { completedCount?: number; grantPrefix?: string } = {},
  ) {
    const c = conditionsOf(rule);
    const now = new Date();
    if (c.newCustomerDays) {
      const u = await tx.user.findUnique({ where: { id: userId }, select: { createdAt: true } });
      if (!u || u.createdAt.getTime() < now.getTime() - c.newCustomerDays * 86_400_000) return false;
    }
    if (c.minPastServices) {
      const past =
        ctx.completedCount !== undefined
          ? ctx.completedCount - 1
          : await tx.bookingItem.count({ where: { status: 'COMPLETED', booking: { customerId: userId } } });
      if (past < c.minPastServices) return false;
    }
    const ruleRows: Prisma.PointsTxnWhereInput = { ruleId: rule.id, kind: 'REWARD', ...(ctx.grantPrefix ? { refId: { startsWith: ctx.grantPrefix } } : {}) };
    if (c.perCustomerLimit) {
      const from = periodStart(c.perCustomerLimit.period, now);
      const n = await tx.pointsTxn.count({ where: { ...ruleRows, userId, ...(from ? { createdAt: { gte: from } } : {}) } });
      if (n >= c.perCustomerLimit.count) return false;
    }
    if (c.maxGrants && (await tx.pointsTxn.count({ where: ruleRows })) >= c.maxGrants) return false;
    if (c.pointsBudget) {
      const used = await tx.pointsTxn.aggregate({ where: { ruleId: rule.id, kind: 'REWARD' }, _sum: { points: true } });
      if ((used._sum.points ?? 0) + points > c.pointsBudget) return false;
    }
    return true;
  }

  /**
   * عدد حجوزات خلال فترة: after a delivered service, each BOOKING_COUNT_PERIOD method counts her delivered services in
   * the current calendar week / month / year (matching its filters) and pays once per period when the count is reached.
   */
  async awardPeriodCounts(tx: Tx, e: Omit<EarnEvent, 'trigger' | 'ref'>, s?: PlatformSettings) {
    const settings = s ?? (await this.settings.get());
    if (!settings.loyaltyEnabled) return 0;
    const rules = await tx.earnRule.findMany({ where: { trigger: 'BOOKING_COUNT_PERIOD', enabled: true, deletedAt: null } });
    let total = 0;
    for (const rule of rules) {
      const unit = rule.periodUnit as 'WEEK' | 'MONTH' | 'YEAR' | null;
      if (!unit || !rule.periodCount) continue;
      const event: EarnEvent = { ...e, trigger: 'BOOKING_COUNT_PERIOD', ref: '' };
      if (pointsForRule(rule, event) <= 0) continue;
      const c = conditionsOf(rule);
      const count = await tx.bookingItem.count({
        where: {
          status: 'COMPLETED',
          completedAt: { gte: periodStart(unit)! },
          booking: { customerId: e.userId, ...(c.cities || rule.cityId ? { cityId: { in: c.cities ?? [rule.cityId!] } } : {}) },
          ...(c.categories || rule.categoryId ? { categoryId: { in: c.categories ?? [rule.categoryId!] } } : {}),
          ...(c.experts ? { expertId: { in: c.experts } } : {}),
        },
      });
      if (count < rule.periodCount) continue;
      if (!(await this.passesHistory(tx, rule, e.userId, rule.points, { completedCount: e.completedCount }))) continue;
      const granted = await this.earn(
        tx,
        { userId: e.userId, kind: 'REWARD', points: rule.points, refId: `${rule.id}:${e.userId}:${periodKey(unit)}`, bookingId: e.bookingId, ruleId: rule.id, note: rule.name },
        settings,
      );
      if (granted) total += rule.points;
    }
    return total;
  }

  // ───────────── Referrals (الترشيح) ─────────────

  /** Her invite code (created once, 7 unambiguous characters). */
  async referralCode(userId: string) {
    const u = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { referralCode: true } });
    if (u.referralCode) return u.referralCode;
    for (let i = 0; i < 5; i++) {
      const code = Array.from({ length: 7 }, () => CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)]).join('');
      const set = await this.prisma.user.updateMany({ where: { id: userId, referralCode: null }, data: { referralCode: code } }).catch(() => ({ count: 0 }));
      if (set.count === 1) return code;
      const again = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { referralCode: true } });
      if (again.referralCode) return again.referralCode;
    }
    throw new Error('could not allocate a referral code');
  }

  private async referrerByCode(tx: Db, code: string) {
    const clean = code.trim().toUpperCase();
    if (!/^[A-Z0-9]{5,12}$/.test(clean)) return null;
    return tx.user.findFirst({ where: { referralCode: clean, deletedAt: null, status: 'ACTIVE' }, select: { id: true } });
  }

  /**
   * A new customer enters a friend's code (ترشيح التطبيق). Only for new accounts (≤ 30 days, no booking yet), once.
   * Methods set to qualify on sign-up pay right away; the others wait for her first delivered service.
   */
  async applyAppCode(userId: string, code: string) {
    return this.prisma.$transaction(async (tx) => {
      const referrer = await this.referrerByCode(tx, code);
      if (!referrer) throw badRequest('referral_code_invalid', 'كود الدعوة غير صحيح');
      if (referrer.id === userId) throw badRequest('referral_self', 'لا يمكنك استخدام كودك');
      const me = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { createdAt: true, role: true } });
      if (me.role !== 'CUSTOMER') throw badRequest('referral_not_customer', 'الدعوات للعميلات فقط');
      if (me.createdAt.getTime() < Date.now() - APP_CODE_WINDOW_DAYS * 86_400_000) throw badRequest('referral_too_late', 'كود الدعوة يُستخدم للحسابات الجديدة فقط');
      const booked = await tx.booking.count({ where: { customerId: userId, status: { not: 'CANCELLED' }, payments: { some: { status: 'PAID' } } } });
      if (booked) throw badRequest('referral_too_late', 'كود الدعوة يُستخدم قبل أول حجز');
      const exists = await tx.referral.findUnique({ where: { refKey: `app:${userId}` } });
      if (exists) throw badRequest('referral_used', 'استخدمتِ كود دعوة من قبل');
      const referral = await tx.referral.create({ data: { kind: 'APP', refKey: `app:${userId}`, referrerId: referrer.id, refereeId: userId } });
      const granted = await this.qualifyReferral(tx, referral, 'SIGNUP', { userId, trigger: 'REFERRAL_APP', ref: referral.id });
      return { ok: true, pointsEarned: granted.referee };
    });
  }

  /**
   * Booking made through an expert link with a friend's code (ترشيح خبيرة). Recorded only for a customer who never booked
   * that expert before. Returns the referral id to store on the booking.
   */
  async recordExpertReferral(tx: Tx, customerId: string, code: string, expertId: string) {
    const referrer = await this.referrerByCode(tx, code);
    if (!referrer || referrer.id === customerId) return null;
    const before = await tx.bookingItem.count({ where: { expertId, booking: { customerId, status: { notIn: ['CANCELLED', 'PENDING_PAYMENT'] } } } });
    if (before) return null;
    const refKey = `expert:${customerId}:${expertId}`;
    const existing = await tx.referral.findUnique({ where: { refKey } });
    if (existing) return existing.status === 'PENDING' ? existing.id : null;
    const r = await tx.referral.create({ data: { kind: 'EXPERT', refKey, referrerId: referrer.id, refereeId: customerId, expertId } });
    return r.id;
  }

  /** After a delivered service: her pending invitations (app / this expert) may qualify now. */
  async onServiceCompleted(tx: Tx, e: Omit<EarnEvent, 'trigger' | 'ref'> & { referralId?: string | null }) {
    const settings = await this.settings.get();
    if (!settings.loyaltyEnabled) return;
    const app = await tx.referral.findUnique({ where: { refKey: `app:${e.userId}` } });
    if (app?.status === 'PENDING' && e.completedCount === 1) {
      await this.qualifyReferral(tx, app, 'FIRST_SERVICE', { ...e, trigger: 'REFERRAL_APP', ref: app.id });
    }
    if (e.referralId && e.expertId) {
      const ex = await tx.referral.findUnique({ where: { id: e.referralId } });
      if (ex?.status === 'PENDING' && ex.kind === 'EXPERT' && ex.expertId === e.expertId && ex.refereeId === e.userId) {
        await this.qualifyReferral(tx, ex, 'FIRST_SERVICE', { ...e, trigger: 'REFERRAL_EXPERT', ref: ex.id });
      }
    }
  }

  /** Pays every matching referral method: `points` to the inviter, `refereePoints` to the friend. */
  private async qualifyReferral(tx: Tx, referral: Referral, stage: 'SIGNUP' | 'FIRST_SERVICE', e: EarnEvent) {
    const settings = await this.settings.get();
    const out = { referrer: 0, referee: 0 };
    if (!settings.loyaltyEnabled) return out;
    const trigger = referral.kind === 'APP' ? 'REFERRAL_APP' : 'REFERRAL_EXPERT';
    const rules = await tx.earnRule.findMany({ where: { trigger, enabled: true, deletedAt: null } });
    let any = false;
    for (const rule of rules) {
      const c = conditionsOf(rule);
      // Expert referrals always qualify on the delivered service; app referrals per the method (default: first service).
      if ((trigger === 'REFERRAL_EXPERT' ? 'FIRST_SERVICE' : (c.referralQualifyOn ?? 'FIRST_SERVICE')) !== stage) continue;
      if (c.referralWithinDays && referral.createdAt.getTime() < Date.now() - c.referralWithinDays * 86_400_000) continue;
      if (pointsForRule(rule, { ...e, trigger }) <= 0) continue;
      const prefix = `${rule.id}:referrer:`;
      if (c.referralsPerReferrer) {
        const from = periodStart(c.referralsPerReferrer.period);
        const n = await tx.pointsTxn.count({ where: { ruleId: rule.id, userId: referral.referrerId, refId: { startsWith: prefix }, ...(from ? { createdAt: { gte: from } } : {}) } });
        if (n >= c.referralsPerReferrer.count) continue;
      }
      if (!(await this.passesHistory(tx, rule, referral.referrerId, rule.points + (rule.refereePoints ?? 0), { grantPrefix: prefix }))) continue;
      const note = `${rule.name}`;
      if (await this.earn(tx, { userId: referral.referrerId, kind: 'REWARD', points: rule.points, refId: `${prefix}${referral.id}`, ruleId: rule.id, note }, settings)) {
        out.referrer += rule.points;
        any = true;
      }
      if (rule.refereePoints && (await this.earn(tx, { userId: referral.refereeId, kind: 'REWARD', points: rule.refereePoints, refId: `${rule.id}:referee:${referral.id}`, ruleId: rule.id, note }, settings))) {
        out.referee += rule.refereePoints;
        any = true;
      }
    }
    if (any) await tx.referral.update({ where: { id: referral.id }, data: { status: 'QUALIFIED', qualifiedAt: new Date() } });
    return out;
  }

  /** «ادعي صديقاتك» screen: her code, the methods in force and her results. */
  async referralSummary(userId: string) {
    const code = await this.referralCode(userId);
    const [rules, invited, qualified, earned] = await Promise.all([
      this.activeRules().then((r) => r.filter((x) => x.trigger === 'REFERRAL_APP' || x.trigger === 'REFERRAL_EXPERT')),
      this.prisma.referral.count({ where: { referrerId: userId } }),
      this.prisma.referral.count({ where: { referrerId: userId, status: 'QUALIFIED' } }),
      this.prisma.pointsTxn.aggregate({
        where: { userId, kind: 'REWARD', rule: { trigger: { in: ['REFERRAL_APP', 'REFERRAL_EXPERT'] } }, refId: { contains: ':referrer:' } },
        _sum: { points: true },
      }),
    ]);
    return {
      code,
      methods: rules.map((r) => ({ id: r.id, trigger: r.trigger, description: r.description, points: r.points, refereePoints: r.refereePoints })),
      invited,
      qualified,
      pointsEarned: earned._sum.points ?? 0,
    };
  }

  /** Earning methods with a ready-made Arabic description (category / city names resolved). */
  async describedRules(where: Prisma.EarnRuleWhereInput = { deletedAt: null }) {
    const [rules, categories, cities] = await Promise.all([
      this.prisma.earnRule.findMany({ where, orderBy: { createdAt: 'asc' } }),
      this.prisma.category.findMany({ select: { id: true, nameAr: true } }),
      this.prisma.city.findMany({ select: { id: true, nameAr: true } }),
    ]);
    const cat = new Map(categories.map((c) => [c.id, c.nameAr]));
    const city = new Map(cities.map((c) => [c.id, c.nameAr]));
    return rules.map((r) => ({
      ...r,
      description: describeRule(r, { category: r.categoryId ? cat.get(r.categoryId) : undefined, city: r.cityId ? city.get(r.cityId) : undefined }),
    }));
  }

  /** Methods a customer can earn with right now (shown in the app). */
  activeRules() {
    const now = new Date();
    return this.describedRules({
      deletedAt: null,
      enabled: true,
      AND: [{ OR: [{ startsAt: null }, { startsAt: { lte: now } }] }, { OR: [{ endsAt: null }, { endsAt: { gt: now } }] }],
    });
  }

  /** SAR value (halalas) of a number of points. */
  valueOf(points: number, s: PlatformSettings) {
    return s.pointsRedeemPoints > 0 ? Math.floor((points * s.pointsRedeemHalalas) / s.pointsRedeemPoints) : 0;
  }

  /**
   * How many points can go on a booking whose payable amount (after coupon) is `baseHalalas`, and what they take off.
   * Zero when the programme is off or the balance is below the minimum.
   */
  redemptionFor(available: number, baseHalalas: number, s: PlatformSettings) {
    if (!s.loyaltyEnabled || available < s.pointsMinRedeem || s.pointsRedeemHalalas <= 0 || baseHalalas <= 0) {
      return { points: 0, halalas: 0 };
    }
    const maxHalalas = Math.floor((baseHalalas * s.pointsMaxDiscountPct) / 100);
    const points = Math.min(available, Math.floor((maxHalalas * s.pointsRedeemPoints) / s.pointsRedeemHalalas));
    const halalas = this.valueOf(points, s);
    return halalas > 0 ? { points, halalas } : { points: 0, halalas: 0 };
  }

  /** Spendable balance (excludes lots that expired but weren't swept yet). */
  async available(userId: string, db: Db = this.prisma) {
    const r = await db.pointsTxn.aggregate({ where: liveLots(userId, new Date()), _sum: { remaining: true } });
    return r._sum.remaining ?? 0;
  }

  // ───────────── Ledger operations (call inside a transaction) ─────────────

  private async lockBalance(tx: Tx, userId: string) {
    const rows = await tx.$queryRaw<{ loyaltyPoints: number }[]>`SELECT "loyaltyPoints" FROM "User" WHERE id = ${userId}::uuid FOR UPDATE`;
    if (!rows.length) throw new Error(`user ${userId} not found`);
    return rows[0].loyaltyPoints;
  }

  /** Adds a lot. Returns false (and changes nothing) when this event was already recorded. */
  async earn(
    tx: Tx,
    e: { userId: string; kind: EarnKind; points: number; refId?: string; bookingId?: string; note?: string; adminId?: string; ruleId?: string },
    s?: PlatformSettings,
  ) {
    if (!Number.isInteger(e.points) || e.points <= 0) return false;
    const settings = s ?? (await this.settings.get());
    let balance = await this.lockBalance(tx, e.userId);
    if (e.refId) {
      const dup = await tx.pointsTxn.findUnique({ where: { kind_refId: { kind: e.kind, refId: e.refId } }, select: { id: true } });
      if (dup) return false;
    }
    balance += e.points;
    await tx.pointsTxn.create({
      data: {
        userId: e.userId,
        kind: e.kind,
        points: e.points,
        remaining: e.points,
        balanceAfter: balance,
        expiresAt: addMonths(new Date(), settings.pointsValidityMonths),
        refId: e.refId,
        bookingId: e.bookingId,
        note: e.note,
        adminId: e.adminId,
        ruleId: e.ruleId,
      },
    });
    await tx.user.update({ where: { id: e.userId }, data: { loyaltyPoints: balance } });
    return true;
  }

  /** Takes points from the soonest-expiring lots. Throws when the spendable balance is too low. */
  async spend(
    tx: Tx,
    e: { userId: string; kind: Extract<PointsKind, 'REDEEM' | 'ADJUSTMENT'>; points: number; refId?: string; bookingId?: string; note?: string; adminId?: string },
  ) {
    if (!Number.isInteger(e.points) || e.points <= 0) return;
    await this.lockBalance(tx, e.userId);
    let balance = await this.expireLocked(tx, e.userId);
    if (balance < e.points) throw badRequest('points_insufficient', 'رصيد النقاط غير كافٍ');

    const lots = await tx.pointsTxn.findMany({
      where: liveLots(e.userId, new Date()),
      orderBy: [{ expiresAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
      select: { id: true, remaining: true },
    });
    let left = e.points;
    for (const lot of lots) {
      if (left === 0) break;
      const take = Math.min(lot.remaining, left);
      // Compare-and-set on the lot's remaining (the user lock already serialises, this is belt and braces).
      const done = await tx.pointsTxn.updateMany({ where: { id: lot.id, remaining: lot.remaining }, data: { remaining: { decrement: take } } });
      if (done.count !== 1) throw badRequest('points_changed', 'تغيّر رصيد النقاط، حاولي مجدداً');
      left -= take;
    }
    if (left > 0) throw badRequest('points_insufficient', 'رصيد النقاط غير كافٍ');

    balance -= e.points;
    await tx.pointsTxn.create({
      data: {
        userId: e.userId,
        kind: e.kind,
        points: -e.points,
        balanceAfter: balance,
        refId: e.refId,
        bookingId: e.bookingId,
        note: e.note,
        adminId: e.adminId,
      },
    });
    await tx.user.update({ where: { id: e.userId }, data: { loyaltyPoints: balance } });
  }

  /** Gives back the points a booking used (once). Called when the booking ends up cancelled with nothing delivered. */
  async refundRedemption(tx: Tx, bookingId: string) {
    const spent = await tx.pointsTxn.findUnique({
      where: { kind_refId: { kind: 'REDEEM', refId: bookingId } },
      select: { userId: true, points: true, bookingId: true },
    });
    if (!spent) return;
    await this.earn(tx, {
      userId: spent.userId,
      kind: 'REDEEM_REFUND',
      points: -spent.points,
      refId: bookingId,
      bookingId: spent.bookingId ?? undefined,
      note: 'إرجاع نقاط حجز ملغي',
    });
  }

  /** Expires due lots of a user whose row is already locked. Returns the new balance. */
  private async expireLocked(tx: Tx, userId: string) {
    const now = new Date();
    const due = await tx.pointsTxn.findMany({
      where: { userId, remaining: { gt: 0 }, expiresAt: { lte: now } },
      orderBy: { expiresAt: 'asc' },
      select: { id: true, remaining: true },
    });
    let balance = (await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { loyaltyPoints: true } })).loyaltyPoints;
    for (const lot of due) {
      const done = await tx.pointsTxn.updateMany({ where: { id: lot.id, remaining: lot.remaining }, data: { remaining: 0 } });
      if (done.count !== 1) continue;
      balance -= lot.remaining;
      await tx.pointsTxn.create({
        data: { userId, kind: 'EXPIRED', points: -lot.remaining, balanceAfter: balance, refId: lot.id, note: 'انتهاء صلاحية النقاط' },
      });
    }
    if (due.length) await tx.user.update({ where: { id: userId }, data: { loyaltyPoints: balance } });
    return balance;
  }

  /** Expires one customer's due lots (own transaction). */
  async expireUser(userId: string) {
    await this.prisma.$transaction(async (tx) => {
      await this.lockBalance(tx, userId);
      await this.expireLocked(tx, userId);
    });
  }

  /** Hourly sweep: expires due lots, customer by customer. Safe on several instances (row lock + CAS). */
  async expireDue() {
    const users = await this.prisma.pointsTxn.findMany({
      where: { remaining: { gt: 0 }, expiresAt: { lte: new Date() } },
      distinct: ['userId'],
      select: { userId: true },
      take: 500,
    });
    for (const u of users) await this.expireUser(u.userId).catch((e: Error) => this.logger.warn(`expire ${u.userId}: ${e.message}`));
  }
}

@Global()
@Module({ providers: [LoyaltyService], exports: [LoyaltyService] })
export class LoyaltyModule {}
