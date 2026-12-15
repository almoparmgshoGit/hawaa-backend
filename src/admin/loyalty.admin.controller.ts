import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';

import { AuditService } from '../common/audit.service.js';
import { type AdminPrincipal, AdminApi, ClientInfo, CurrentAdmin, RequirePermissions } from '../common/auth-context.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { dateKey, paginate, pagination, searchText, slug, text, uuid } from '../common/schemas.js';
import { riyadhToUtc, utcToRiyadh } from '../common/time.js';
import type { EarnRule, PlatformSettings, Prisma } from '../generated/prisma/client.js';
import { EarnTrigger, type PointsKind } from '../generated/prisma/enums.js';
import { allowedConditions, CONDITION_LIBRARY, type Conditions, conditionsSchema } from '../loyalty/conditions.js';
import { conditionsOf, SERVICE_TRIGGERS, triggerLabel } from '../loyalty/earn-rules.js';
import { LoyaltyService } from '../loyalty/loyalty.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';

const int = (min: number, max: number) => z.number().int().min(min).max(max);

/** Redeem-side rules + programme switch. How points are EARNED is the EarnRule list below. */
const rulesUpdate = z
  .strictObject({
    loyaltyEnabled: z.boolean(),
    pointsRedeemPoints: int(1, 100_000),
    pointsRedeemHalalas: int(1, 1_000_000),
    pointsMinRedeem: int(0, 100_000),
    pointsMaxDiscountPct: int(0, 100),
    pointsValidityMonths: int(1, 60),
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');

/**
 * طريقة كسب — fields without .default(): zod 4 applies defaults inside .partial(), so the PATCH schema is built from
 * these plain fields and the create defaults are applied in code.
 */
const ruleFields = {
  name: text(60),
  mode: z.enum(['FIXED', 'PER_AMOUNT']),
  points: int(1, 10_000),
  perRiyals: int(1, 10_000).nullable(),
  categoryId: slug.nullable(),
  cityId: slug.nullable(),
  minAmountHalalas: int(100, 10_000_000).nullable(),
  milestone: int(2, 1000).nullable(),
  /** BOOKING_COUNT_PERIOD: N delivered services within a calendar week / month / year. */
  periodUnit: z.enum(['WEEK', 'MONTH', 'YEAR']).nullable(),
  periodCount: int(2, 1000).nullable(),
  /** REFERRAL_*: points for the invited friend. */
  refereePoints: int(1, 10_000).nullable(),
  /** مكتبة الشروط — see src/loyalty/conditions.ts. */
  conditions: conditionsSchema,
  /** Riyadh dates "YYYY-MM-DD": active from the start of `startsOn` to the end of `endsOn`. */
  startsOn: dateKey.nullable(),
  endsOn: dateKey.nullable(),
  enabled: z.boolean(),
};
const createRule = z.strictObject({ ...ruleFields, trigger: z.enum(EarnTrigger) }).partial().required({ name: true, trigger: true, points: true });
/** The trigger can't change once created (its history and stats would mean something else) — delete and add a new one. */
const updateRule = z
  .strictObject(ruleFields)
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');

const MAX_RULES = 50;

/** UI groups: earn = rewards + refunds of spent points, redeem = spent on bookings, expired, adjust = admin changes. */
const LOG_TYPES = {
  earn: ['REWARD', 'BOOKING', 'WELCOME', 'REVIEW', 'REDEEM_REFUND'],
  redeem: ['REDEEM'],
  expired: ['EXPIRED'],
  adjust: ['ADJUSTMENT'],
} as const satisfies Record<string, PointsKind[]>;
const GRANTED_KINDS: PointsKind[] = ['REWARD', 'BOOKING', 'WELCOME', 'REVIEW', 'ADJUSTMENT'];

const logQuery = pagination.extend({
  type: z.enum(['earn', 'redeem', 'expired', 'adjust']).optional(),
  kind: z.enum(['REWARD', 'BOOKING', 'WELCOME', 'REVIEW', 'REDEEM', 'REDEEM_REFUND', 'EXPIRED', 'ADJUSTMENT']).optional(),
  ruleId: uuid.optional(),
  q: searchText,
  customerId: uuid.optional(),
});

const adjustBody = z.strictObject({
  /** Signed: + adds a lot, − takes from her balance. */
  points: z
    .number()
    .int()
    .min(-100_000)
    .max(100_000)
    .refine((n) => n !== 0, 'points must not be 0'),
  note: text(200),
});

const monthStart = (offset = 0) => {
  const [y, m] = utcToRiyadh(new Date()).date.slice(0, 7).split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + offset, 1));
  return riyadhToUtc(d.toISOString().slice(0, 10), '00:00');
};

const dayStart = (date: string) => {
  try {
    return riyadhToUtc(date, '00:00');
  } catch {
    throw badRequest('invalid_date', 'التاريخ غير صحيح');
  }
};

/** What the rule would store, validated as a whole (create, or existing row + patch). */
type RuleDraft = Omit<EarnRule, 'id' | 'createdAt' | 'updatedAt' | 'deletedAt' | 'conditions'> & { conditions: Conditions };

@AdminApi()
@RequirePermissions('LOYALTY')
@Controller('admin/loyalty')
export class AdminLoyaltyController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly loyalty: LoyaltyService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Redeem rules + KPIs + every earning method with its numbers this month. */
  @Get()
  async overview() {
    const s = await this.settings.get();
    const [thisMonth, lastMonth] = [monthStart(), monthStart(-1)];
    const sumPoints = (where: Prisma.PointsTxnWhereInput) => this.prisma.pointsTxn.aggregate({ where, _sum: { points: true } });
    const [granted, grantedPrev, redeemed, refunded, withPoints, outstanding, rules, perRule] = await Promise.all([
      sumPoints({ points: { gt: 0 }, kind: { in: GRANTED_KINDS }, createdAt: { gte: thisMonth } }),
      sumPoints({ points: { gt: 0 }, kind: { in: GRANTED_KINDS }, createdAt: { gte: lastMonth, lt: thisMonth } }),
      sumPoints({ kind: 'REDEEM', createdAt: { gte: thisMonth } }),
      sumPoints({ kind: 'REDEEM_REFUND', createdAt: { gte: thisMonth } }),
      this.prisma.user.count({ where: { role: 'CUSTOMER', loyaltyPoints: { gt: 0 } } }),
      this.prisma.user.aggregate({ where: { role: 'CUSTOMER' }, _sum: { loyaltyPoints: true } }),
      this.loyalty.describedRules(),
      this.prisma.pointsTxn.groupBy({
        by: ['ruleId'],
        where: { kind: 'REWARD', createdAt: { gte: thisMonth } },
        _count: { _all: true },
        _sum: { points: true },
      }),
    ]);
    const grantedNow = granted._sum.points ?? 0;
    const grantedBefore = grantedPrev._sum.points ?? 0;
    const redeemedNet = Math.max(0, -(redeemed._sum.points ?? 0) - (refunded._sum.points ?? 0));
    const outstandingPoints = outstanding._sum.loyaltyPoints ?? 0;
    const month = new Map(perRule.map((r) => [r.ruleId, r]));
    return {
      rules: this.redeemRules(s),
      stats: {
        grantedThisMonth: grantedNow,
        grantedTrendPct: grantedBefore ? Math.round(((grantedNow - grantedBefore) / grantedBefore) * 100) : null,
        redeemedThisMonth: redeemedNet,
        redeemedValueHalalas: this.loyalty.valueOf(redeemedNet, s),
        customersWithPoints: withPoints,
        outstandingPoints,
        /** What the platform owes in discounts if every balance were used. */
        outstandingValueHalalas: this.loyalty.valueOf(outstandingPoints, s),
      },
      earnRules: rules.map((r) => ({
        ...this.present(r, s),
        description: r.description,
        grantedThisMonth: month.get(r.id)?._count._all ?? 0,
        pointsThisMonth: month.get(r.id)?._sum.points ?? 0,
      })),
    };
  }

  private redeemRules(s: PlatformSettings) {
    return {
      loyaltyEnabled: s.loyaltyEnabled,
      pointsRedeemPoints: s.pointsRedeemPoints,
      pointsRedeemHalalas: s.pointsRedeemHalalas,
      pointsMinRedeem: s.pointsMinRedeem,
      pointsMaxDiscountPct: s.pointsMaxDiscountPct,
      pointsValidityMonths: s.pointsValidityMonths,
      updatedAt: s.updatedAt,
    };
  }

  /** Rule as the dashboard edits it (Riyadh dates) + what it costs: % of the service price returned as points value. */
  private present(r: EarnRule, s: PlatformSettings) {
    return {
      id: r.id,
      name: r.name,
      trigger: r.trigger,
      mode: r.mode,
      points: r.points,
      perRiyals: r.perRiyals,
      categoryId: r.categoryId,
      cityId: r.cityId,
      minAmountHalalas: r.minAmountHalalas,
      milestone: r.milestone,
      periodUnit: r.periodUnit,
      periodCount: r.periodCount,
      refereePoints: r.refereePoints,
      conditions: conditionsOf(r),
      startsOn: r.startsAt ? utcToRiyadh(r.startsAt).date : null,
      // Stored as the exclusive end (next day 00:00) → shown as the last active day.
      endsOn: r.endsAt ? utcToRiyadh(new Date(r.endsAt.getTime() - 1)).date : null,
      enabled: r.enabled,
      cashbackPct:
        r.mode === 'PER_AMOUNT' && r.perRiyals ? Math.round((this.loyalty.valueOf(r.points, s) / (r.perRiyals * 100)) * 1000) / 10 : null,
    };
  }

  /** Whole-rule checks (create, and existing row + patch). */
  private async validate(d: RuleDraft, s: PlatformSettings) {
    if (d.mode === 'PER_AMOUNT') {
      if (d.trigger !== 'BOOKING_COMPLETED') throw badRequest('mode_invalid', 'الكسب حسب المبلغ متاح لطريقة «كل خدمة مكتملة» فقط');
      if (!d.perRiyals) throw badRequest('per_riyals_required', 'حددي المبلغ (بالريال) لكل دفعة نقاط');
      // Never give back more value than she paid.
      if (this.loyalty.valueOf(d.points, s) > d.perRiyals * 100) throw badRequest('too_generous', 'قيمة النقاط أكبر من المبلغ المدفوع لكسبها');
    } else if (d.perRiyals !== null) {
      throw badRequest('per_riyals_invalid', 'المبلغ لكل نقطة يُستخدم مع الكسب حسب المبلغ فقط');
    }
    if ((d.trigger === 'BOOKING_MILESTONE') !== (d.milestone !== null)) {
      throw badRequest('milestone_invalid', d.trigger === 'BOOKING_MILESTONE' ? 'حددي عدد الخدمات المكتملة' : 'عدد الخدمات يُستخدم مع طريقة «عدد خدمات مكتملة» فقط');
    }
    if (!SERVICE_TRIGGERS.includes(d.trigger) && (d.categoryId || d.cityId)) throw badRequest('filter_invalid', 'تحديد القسم أو المدينة متاح لطرق الكسب المرتبطة بالخدمات فقط');
    if (d.minAmountHalalas && !['BOOKING_COMPLETED', 'FIRST_BOOKING'].includes(d.trigger)) {
      throw badRequest('filter_invalid', 'الحد الأدنى للمبلغ متاح لطريقتي «كل خدمة مكتملة» و«أول خدمة مكتملة» فقط');
    }
    if (d.startsAt && d.endsAt && d.startsAt >= d.endsAt) throw badRequest('dates_invalid', 'تاريخ النهاية يجب أن يكون بعد البداية');
    // عدد حجوزات خلال فترة
    const isPeriod = d.trigger === 'BOOKING_COUNT_PERIOD';
    if (isPeriod && (!d.periodUnit || !d.periodCount)) throw badRequest('period_required', 'حددي الفترة (أسبوع / شهر / سنة) وعدد الحجوزات');
    if (!isPeriod && (d.periodUnit || d.periodCount)) throw badRequest('period_invalid', 'الفترة وعدد الحجوزات لطريقة «عدد حجوزات خلال فترة» فقط');
    if (isPeriod && d.mode !== 'FIXED') throw badRequest('mode_invalid', 'هذه الطريقة تمنح عدد نقاط ثابت');
    // Referrals
    const isReferral = d.trigger === 'REFERRAL_APP' || d.trigger === 'REFERRAL_EXPERT';
    if (!isReferral && d.refereePoints) throw badRequest('referee_invalid', 'نقاط الصديقة لطرق الترشيح فقط');
    // Conditions library: only the ones that make sense for this method, and they must be coherent.
    const allowed = allowedConditions(d.trigger);
    const bad = (Object.keys(d.conditions) as (keyof Conditions)[]).filter((k) => !allowed.has(k));
    if (bad.length) {
      const names = bad.map((k) => CONDITION_LIBRARY.find((c) => c.key === k)?.label ?? k).join('، ');
      throw badRequest('condition_invalid', `الشروط التالية لا تنطبق على «${triggerLabel[d.trigger]}»: ${names}`);
    }
    const c = d.conditions;
    if (c.minAmountHalalas && c.maxAmountHalalas && c.minAmountHalalas > c.maxAmountHalalas) throw badRequest('amount_range', 'الحد الأدنى للمبلغ أكبر من الحد الأعلى');
    const [cats, cities, experts] = await Promise.all([
      c.categories ? this.prisma.category.count({ where: { id: { in: c.categories } } }) : 0,
      c.cities ? this.prisma.city.count({ where: { id: { in: c.cities } } }) : 0,
      c.experts ? this.prisma.expertProfile.count({ where: { userId: { in: c.experts } } }) : 0,
    ]);
    if (c.categories && cats !== new Set(c.categories).size) throw badRequest('category_invalid', 'أحد الأقسام غير موجود');
    if (c.cities && cities !== new Set(c.cities).size) throw badRequest('city_invalid', 'إحدى المدن غير موجودة');
    if (c.experts && experts !== new Set(c.experts).size) throw badRequest('expert_invalid', 'إحدى الخبيرات غير موجودة');
    const [cat, city] = await Promise.all([
      d.categoryId ? this.prisma.category.count({ where: { id: d.categoryId } }) : 1,
      d.cityId ? this.prisma.city.count({ where: { id: d.cityId } }) : 1,
    ]);
    if (!cat) throw badRequest('category_invalid', 'القسم غير موجود');
    if (!city) throw badRequest('city_invalid', 'المدينة غير موجودة');
  }

  private dates(b: { startsOn?: string | null; endsOn?: string | null }) {
    const out: { startsAt?: Date | null; endsAt?: Date | null } = {};
    if (b.startsOn !== undefined) out.startsAt = b.startsOn ? dayStart(b.startsOn) : null;
    if (b.endsOn !== undefined) out.endsAt = b.endsOn ? new Date(dayStart(b.endsOn).getTime() + 86_400_000) : null;
    return out;
  }

  /** Changing earn/redeem rules is a settings change → needs SETTINGS as well (permissions merge with the class's). */
  @Patch('rules')
  @RequirePermissions('SETTINGS')
  async updateRules(@Body({ schema: rulesUpdate }) body: z.infer<typeof rulesUpdate>, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.platformSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
      const changed = Object.fromEntries(Object.entries(body).filter(([k, v]) => current[k as keyof typeof current] !== v));
      await tx.platformSettings.update({ where: { id: 1 }, data: body });
      await this.audit.log(admin, { action: 'loyalty_rules_updated', area: 'settings', meta: { changed }, ip: client.ip }, tx);
    });
    this.settings.invalidate();
    return this.overview();
  }

  @Post('earn-rules')
  @RequirePermissions('SETTINGS')
  async createRule(@Body({ schema: createRule }) b: z.infer<typeof createRule>, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    const s = await this.settings.get();
    const draft: RuleDraft = {
      name: b.name,
      trigger: b.trigger,
      mode: b.mode ?? 'FIXED',
      points: b.points,
      perRiyals: b.perRiyals ?? null,
      categoryId: b.categoryId ?? null,
      cityId: b.cityId ?? null,
      minAmountHalalas: b.minAmountHalalas ?? null,
      milestone: b.milestone ?? null,
      periodUnit: b.periodUnit ?? null,
      periodCount: b.periodCount ?? null,
      refereePoints: b.refereePoints ?? null,
      conditions: b.conditions ?? {},
      startsAt: null,
      endsAt: null,
      enabled: b.enabled ?? true,
      ...this.dates(b),
    };
    await this.validate(draft, s);
    const rule = await this.prisma.$transaction(async (tx) => {
      if ((await tx.earnRule.count({ where: { deletedAt: null } })) >= MAX_RULES) throw conflict('too_many_rules', `الحد الأقصى ${MAX_RULES} طريقة كسب`);
      const created = await tx.earnRule.create({ data: draft });
      await this.audit.log(admin, { action: 'earn_rule_created', area: 'settings', targetType: 'earn_rule', targetId: created.id, meta: { ...draft }, ip: client.ip }, tx);
      return created;
    });
    return this.present(rule, s);
  }

  @Patch('earn-rules/:id')
  @RequirePermissions('SETTINGS')
  async updateRule(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: updateRule }) b: z.infer<typeof updateRule>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    const s = await this.settings.get();
    const current = await this.prisma.earnRule.findFirst({ where: { id, deletedAt: null } });
    if (!current) throw notFound();
    const { startsOn: _s, endsOn: _e, ...rest } = b;
    const patch = { ...rest, ...this.dates(b) };
    const { id: _id, createdAt: _c, updatedAt: _u, deletedAt: _d, conditions: _cond, ...prev } = current;
    await this.validate({ ...prev, conditions: conditionsOf(current), ...patch }, s);
    const rule = await this.prisma.$transaction(async (tx) => {
      // Compare-and-set on updatedAt: two admins editing the same rule can't silently overwrite each other.
      const done = await tx.earnRule.updateMany({ where: { id, deletedAt: null, updatedAt: current.updatedAt }, data: patch });
      if (done.count !== 1) throw conflict('rule_changed', 'تم تعديل طريقة الكسب من مكان آخر، حدّثي الصفحة');
      await this.audit.log(admin, { action: 'earn_rule_updated', area: 'settings', targetType: 'earn_rule', targetId: id, meta: { changed: patch }, ip: client.ip }, tx);
      return tx.earnRule.findUniqueOrThrow({ where: { id } });
    });
    return this.present(rule, s);
  }

  /** Soft delete: no new points from it; points already granted stay, and the log keeps its name. */
  @Delete('earn-rules/:id')
  @RequirePermissions('DELETE_DATA')
  @RequirePermissions('SETTINGS')
  async deleteRule(@Param('id', { schema: uuid }) id: string, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    await this.prisma.$transaction(async (tx) => {
      const done = await tx.earnRule.updateMany({ where: { id, deletedAt: null }, data: { deletedAt: new Date(), enabled: false } });
      if (done.count !== 1) throw notFound();
      await this.audit.log(admin, { action: 'earn_rule_deleted', area: 'settings', targetType: 'earn_rule', targetId: id, ip: client.ip }, tx);
    });
    return { id, deleted: true };
  }

  /**
   * مكتبة الشروط — every earning method and every condition the dashboard can attach (with the methods each applies to),
   * so the rule editor is driven by the server's catalogue rather than a copy in the UI.
   */
  @Get('condition-library')
  conditionLibrary() {
    const triggers = (Object.keys(triggerLabel) as EarnTrigger[]).map((t) => ({
      trigger: t,
      label: triggerLabel[t],
      conditions: CONDITION_LIBRARY.filter((c) => c.triggers.includes(t)).map((c) => c.key),
      perAmount: t === 'BOOKING_COMPLETED',
      milestone: t === 'BOOKING_MILESTONE',
      period: t === 'BOOKING_COUNT_PERIOD',
      referral: t === 'REFERRAL_APP' || t === 'REFERRAL_EXPERT',
    }));
    return { triggers, conditions: CONDITION_LIBRARY.map(({ triggers: _t, ...c }) => c), periods: ['DAY', 'WEEK', 'MONTH', 'YEAR', 'EVER'] };
  }

  /** الترشيحات — who invited whom, and whether it was rewarded. */
  @Get('referrals')
  async referrals(@Query({ schema: pagination.extend({ status: z.enum(['PENDING', 'QUALIFIED', 'EXPIRED']).optional(), kind: z.enum(['APP', 'EXPERT']).optional() }) }) q: z.infer<typeof pagination> & { status?: 'PENDING' | 'QUALIFIED' | 'EXPIRED'; kind?: 'APP' | 'EXPERT' }) {
    const where: Prisma.ReferralWhereInput = { status: q.status, kind: q.kind };
    const person = { select: { id: true, firstName: true, lastName: true, phone: true } } as const;
    const [rows, total, byStatus] = await Promise.all([
      this.prisma.referral.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        ...paginate(q),
        select: { id: true, kind: true, status: true, expertId: true, createdAt: true, qualifiedAt: true, referrer: person, referee: person },
      }),
      this.prisma.referral.count({ where }),
      this.prisma.referral.groupBy({ by: ['kind', 'status'], _count: { _all: true } }),
    ]);
    const expertIds = [...new Set(rows.map((r) => r.expertId).filter((x): x is string => !!x))];
    const experts = expertIds.length ? await this.prisma.expertProfile.findMany({ where: { userId: { in: expertIds } }, select: { userId: true, displayName: true } }) : [];
    return {
      items: rows.map((r) => ({ ...r, expert: r.expertId ? (experts.find((e) => e.userId === r.expertId)?.displayName ?? null) : null })),
      total,
      page: q.page,
      pageSize: q.pageSize,
      stats: byStatus.map((s) => ({ kind: s.kind, status: s.status, count: s._count._all })),
    };
  }

  /** سجل النقاط — newest first; search by customer name / phone / booking number. */
  @Get('log')
  async log(@Query({ schema: logQuery }) q: z.infer<typeof logQuery>) {
    const number = q.q && /^(HW-)?#?\d{1,7}$/i.test(q.q) ? Number(q.q.replace(/^(HW-)?#?/i, '')) : undefined;
    const phone = q.q && /^\+?\d{8,13}$/.test(q.q) ? q.q.replace(/^\+?(966|0)/, '') : undefined;
    const where: Prisma.PointsTxnWhereInput = {
      userId: q.customerId,
      ruleId: q.ruleId,
      kind: q.kind ?? (q.type ? { in: [...LOG_TYPES[q.type]] } : undefined),
      ...(number !== undefined
        ? { booking: { number } }
        : phone !== undefined
          ? { user: { phone: { contains: phone } } }
          : q.q
            ? { OR: [{ user: { firstName: { contains: q.q, mode: 'insensitive' } } }, { user: { lastName: { contains: q.q, mode: 'insensitive' } } }] }
            : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.pointsTxn.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        ...paginate(q),
        select: {
          id: true,
          kind: true,
          points: true,
          balanceAfter: true,
          note: true,
          createdAt: true,
          rule: { select: { id: true, name: true } },
          user: { select: { id: true, firstName: true, lastName: true } },
          booking: { select: { id: true, number: true } },
        },
      }),
      this.prisma.pointsTxn.count({ where }),
    ]);
    return { items, total, page: q.page, pageSize: q.pageSize };
  }

  /** Manual add / deduct (goodwill, correction). Audit-logged with the admin's note. */
  @Post('customers/:id/adjust')
  @RequirePermissions('ADJUST_POINTS')
  @HttpCode(200)
  async adjust(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: adjustBody }) body: z.infer<typeof adjustBody>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    const customer = await this.prisma.user.findFirst({ where: { id, role: 'CUSTOMER' }, select: { id: true } });
    if (!customer) throw notFound();
    const s = await this.settings.get();
    await this.prisma.$transaction(async (tx) => {
      const e = { userId: id, kind: 'ADJUSTMENT' as const, points: Math.abs(body.points), note: body.note, adminId: admin.id };
      if (body.points > 0) await this.loyalty.earn(tx, e, s);
      else await this.loyalty.spend(tx, e);
      await this.audit.log(
        admin,
        { action: 'customer_points_adjusted', area: 'customers', targetType: 'user', targetId: id, meta: { points: body.points, reason: body.note }, ip: client.ip },
        tx,
      );
    });
    this.notifications.pointsAdjusted(id, body.points, body.note);
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id }, select: { loyaltyPoints: true } });
    return { id, balance: user.loyaltyPoints };
  }
}
