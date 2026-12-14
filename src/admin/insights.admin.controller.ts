import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';

import { type AdminPrincipal, AdminApi, CurrentAdmin, RequirePermissions } from '../common/auth-context.js';
import { paginate, pagination } from '../common/schemas.js';
import { addHours, riyadhToUtc, utcToRiyadh } from '../common/time.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { bookingCommission, COMMISSION_SELECT, COMMISSION_SQL } from '../common/commission.js';
import { SettingsService } from '../settings/settings.service.js';

/**
 * Read-only aggregates for the dashboard pages (home, revenue, payments, experts/bookings KPIs).
 * Every number is computed with COUNT/SUM/GROUP BY in the database — no row dumps.
 * "Booking value" = bookings that are confirmed or done (UPCOMING, IN_PROGRESS, COMPLETED).
 * Months/days/weeks are Riyadh calendar periods (UTC+3, no DST).
 */
const LIVE = ['UPCOMING', 'IN_PROGRESS', 'COMPLETED'] as const;

const ym = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

/** "YYYY-MM" of now in Riyadh. */
const currentMonth = () => utcToRiyadh(new Date()).date.slice(0, 7);
const monthStart = (m: string) => riyadhToUtc(`${m}-01`, '00:00');
const shiftMonth = (m: string, delta: number) => {
  const [y, mo] = m.split('-').map(Number);
  const d = new Date(Date.UTC(y, mo - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};
const todayStart = () => riyadhToUtc(utcToRiyadh(new Date()).date, '00:00');

type SeriesRow = { k: string; v: bigint | null; c: bigint | null };
const num = (v: bigint | number | null | undefined) => Number(v ?? 0);

@AdminApi()
@Controller('admin/insights')
export class AdminInsightsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  /** Value & commission of live bookings since `since`, bucketed by Riyadh day/week/month (parameterised SQL). */
  private series(unit: 'day' | 'week' | 'month', since: Date) {
    const fmt = unit === 'month' ? 'YYYY-MM' : 'YYYY-MM-DD';
    switch (unit) {
      case 'day':
        return this.prisma.$queryRaw<SeriesRow[]>`
          SELECT to_char(date_trunc('day', b."createdAt" + interval '3 hours'), ${fmt}) AS k,
                 SUM(b."subtotalHalalas")::bigint AS v, SUM(${COMMISSION_SQL})::bigint AS c
          FROM "Booking" b WHERE b.status IN ('UPCOMING','IN_PROGRESS','COMPLETED') AND b."createdAt" >= ${since}
          GROUP BY 1`;
      case 'week':
        return this.prisma.$queryRaw<SeriesRow[]>`
          SELECT to_char(date_trunc('week', b."createdAt" + interval '3 hours'), ${fmt}) AS k,
                 SUM(b."subtotalHalalas")::bigint AS v, SUM(${COMMISSION_SQL})::bigint AS c
          FROM "Booking" b WHERE b.status IN ('UPCOMING','IN_PROGRESS','COMPLETED') AND b."createdAt" >= ${since}
          GROUP BY 1`;
      default:
        return this.prisma.$queryRaw<SeriesRow[]>`
          SELECT to_char(date_trunc('month', b."createdAt" + interval '3 hours'), ${fmt}) AS k,
                 SUM(b."subtotalHalalas")::bigint AS v, SUM(${COMMISSION_SQL})::bigint AS c
          FROM "Booking" b WHERE b.status IN ('UPCOMING','IN_PROGRESS','COMPLETED') AND b."createdAt" >= ${since}
          GROUP BY 1`;
    }
  }

  /** Fills empty periods with zeros, oldest → newest. */
  private async buckets(unit: 'day' | 'week' | 'month', count: number) {
    const today = utcToRiyadh(new Date()).date;
    const keys: string[] = [];
    if (unit === 'month') {
      const m = today.slice(0, 7);
      for (let i = count - 1; i >= 0; i--) keys.push(shiftMonth(m, -i));
    } else {
      const base = new Date(`${today}T00:00:00Z`);
      if (unit === 'week') base.setUTCDate(base.getUTCDate() - ((base.getUTCDay() + 6) % 7)); // Monday (date_trunc week)
      const step = unit === 'week' ? 7 : 1;
      for (let i = count - 1; i >= 0; i--) keys.push(new Date(base.getTime() - i * step * 86_400_000).toISOString().slice(0, 10));
    }
    const since = unit === 'month' ? monthStart(keys[0]) : riyadhToUtc(keys[0], '00:00');
    const rows = await this.series(unit, since);
    const byKey = new Map(rows.map((r) => [r.k, r]));
    return keys.map((k) => ({ key: k, valueHalalas: num(byKey.get(k)?.v), commissionHalalas: num(byKey.get(k)?.c) }));
  }

  /**
   * Service value (full price) and the platform commission on it. Coupon / points discounts come off the deposit and are
   * the platform's cost (`discounts`), so they don't reduce the experts' dues: dues = value − commission; net = commission − discounts.
   */
  private async commissionOf(where: Prisma.BookingWhereInput) {
    // Per service: an exempt expert's services carry 0%.
    const rows = await this.prisma.booking.findMany({ where, select: { ...COMMISSION_SELECT, discountHalalas: true, pointsHalalas: true } });
    const value = rows.reduce((s, b) => s + b.subtotalHalalas, 0);
    const commission = rows.reduce((s, b) => s + bookingCommission(b), 0);
    const discounts = rows.reduce((s, b) => s + b.discountHalalas + b.pointsHalalas, 0);
    return { value, commission, discounts };
  }

  /** Home dashboard — any signed-in admin. */
  @Get('home')
  async home(@CurrentAdmin() admin: AdminPrincipal) {
    // Without FINANCE_HOME every money figure is zeroed and `money: false` tells the dashboard to hide them.
    const showMoney = admin.permissions.includes('FINANCE_HOME');
    const live = { status: { in: [...LIVE] } };
    const [
      cities,
      activeExperts,
      customers,
      bookings,
      money,
      byStatus,
      pendingJoin,
      pendingWithdrawals,
      complaintsOpen,
      complaintsNew,
      daily,
      weekly,
      monthly,
      cityExperts,
      cityCustomers,
      cityBookings,
      categories,
      top,
      activity,
    ] = await Promise.all([
      this.prisma.city.findMany({ where: { enabled: true }, orderBy: { sortOrder: 'asc' }, select: { id: true, nameAr: true } }),
      this.prisma.expertProfile.count({ where: { status: 'ACTIVE' } }),
      this.prisma.user.count({ where: { role: 'CUSTOMER' } }),
      this.prisma.booking.count(),
      this.commissionOf(live),
      this.prisma.booking.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.joinRequest.count({ where: { status: 'PENDING' } }),
      // Experts the company still owes (تصفية المستحقات) — shaped like the old pending withdrawals.
      this.prisma.user
        .aggregate({ where: { role: 'EXPERT', walletBalance: { gt: 0 } }, _count: { _all: true }, _sum: { walletBalance: true } })
        .then((r) => ({ _count: r._count, _sum: { amountHalalas: r._sum.walletBalance } })),
      this.prisma.complaint.count({ where: { status: { in: ['OPEN', 'IN_PROGRESS'] } } }),
      this.prisma.complaint.count({ where: { status: 'OPEN' } }),
      this.buckets('day', 7),
      this.buckets('week', 6),
      this.buckets('month', 6),
      // An expert counts in every city she serves.
      this.prisma.expertProfile.findMany({ where: { status: 'ACTIVE' }, select: { serviceCityIds: true } }),
      this.prisma.user.groupBy({ by: ['cityId'], where: { role: 'CUSTOMER' }, _count: { _all: true } }),
      this.prisma.booking.groupBy({ by: ['cityId'], where: live, _count: { _all: true }, _sum: { subtotalHalalas: true } }),
      this.prisma.bookingItem.groupBy({ by: ['categoryId'], where: { status: { not: 'CANCELLED' } }, _count: { _all: true } }),
      this.prisma.bookingItem.groupBy({
        by: ['expertId'],
        where: { status: { not: 'CANCELLED' } },
        _count: { _all: true },
        orderBy: { _count: { expertId: 'desc' } },
        take: 5,
      }),
      this.activity(),
    ]);

    const [categoryNames, topProfiles] = await Promise.all([
      this.prisma.category.findMany({ select: { id: true, nameAr: true } }),
      this.prisma.expertProfile.findMany({
        where: { userId: { in: top.map((t) => t.expertId) } },
        select: { userId: true, displayName: true, serviceCityId: true, ratingSum: true, ratingCount: true },
      }),
    ]);
    const cityName = new Map(cities.map((c) => [c.id, c.nameAr]));
    const count = (rows: { _count: { _all: number } }[], pick: (r: never) => string | null, id: string) =>
      rows.find((r) => pick(r as never) === id)?._count._all ?? 0;

    const m = (halalas: number) => (showMoney ? halalas : 0);
    const bucket = (rows: { key: string; valueHalalas: number; commissionHalalas: number }[]) =>
      rows.map((r) => ({ ...r, valueHalalas: m(r.valueHalalas), commissionHalalas: m(r.commissionHalalas) }));
    return {
      money: showMoney,
      totals: {
        cities: cities.length,
        activeExperts,
        customers,
        bookings,
        valueHalalas: m(money.value),
        commissionHalalas: m(money.commission),
      },
      pending: {
        joinRequests: pendingJoin,
        withdrawals: { count: pendingWithdrawals._count._all, amountHalalas: m(pendingWithdrawals._sum.amountHalalas ?? 0) },
        complaints: { count: complaintsOpen, urgent: complaintsNew },
      },
      statuses: Object.fromEntries(byStatus.map((b) => [b.status, b._count._all])),
      series: { daily: bucket(daily), weekly: bucket(weekly), monthly: bucket(monthly) },
      cities: cities
        .map((c) => {
          const b = cityBookings.find((r) => r.cityId === c.id);
          return {
            id: c.id,
            name: c.nameAr,
            experts: cityExperts.filter((e) => e.serviceCityIds.includes(c.id)).length,
            customers: count(cityCustomers, (r: { cityId: string | null }) => r.cityId, c.id),
            bookings: b?._count._all ?? 0,
            valueHalalas: m(b?._sum.subtotalHalalas ?? 0),
          };
        })
        .sort((a, b) => b.valueHalalas - a.valueHalalas || b.bookings - a.bookings || b.customers - a.customers),
      categories: categories
        .map((c) => ({ id: c.categoryId, name: categoryNames.find((n) => n.id === c.categoryId)?.nameAr ?? c.categoryId, bookings: c._count._all }))
        .sort((a, b) => b.bookings - a.bookings),
      topExperts: top.map((t) => {
        const p = topProfiles.find((x) => x.userId === t.expertId);
        return {
          id: t.expertId,
          name: p?.displayName ?? '—',
          city: (p?.serviceCityId && cityName.get(p.serviceCityId)) || '—',
          bookings: t._count._all,
          rating: p?.ratingCount ? Math.round((p.ratingSum / p.ratingCount) * 10) / 10 : null,
        };
      }),
      activity: showMoney ? activity : activity.map((a) => ({ ...a, amountHalalas: undefined })),
    };
  }

  /** Latest platform events (no phone numbers). */
  private async activity() {
    const [bookings, cancels, joins, reviews, withdrawals] = await Promise.all([
      this.prisma.booking.findMany({
        where: { status: { not: 'PENDING_PAYMENT' } },
        orderBy: { createdAt: 'desc' },
        take: 6,
        select: { id: true, number: true, totalHalalas: true, createdAt: true, customer: { select: { firstName: true, lastName: true } }, items: { select: { serviceName: true } } },
      }),
      this.prisma.booking.findMany({
        where: { status: 'CANCELLED', cancelledAt: { not: null }, cancelledBy: { not: 'system' } },
        orderBy: { cancelledAt: 'desc' },
        take: 3,
        select: { id: true, number: true, cancelledAt: true, cancelledBy: true },
      }),
      this.prisma.joinRequest.findMany({ orderBy: { createdAt: 'desc' }, take: 3, select: { id: true, pageName: true, createdAt: true, categories: true } }),
      this.prisma.review.findMany({ orderBy: { createdAt: 'desc' }, take: 3, select: { id: true, rating: true, createdAt: true, expert: { select: { displayName: true } } } }),
      this.prisma.withdrawal.findMany({ orderBy: { createdAt: 'desc' }, take: 3, select: { id: true, amountHalalas: true, createdAt: true, expert: { select: { displayName: true } } } }),
    ]);
    const name = (c: { firstName: string | null; lastName: string | null }) => [c.firstName, c.lastName].filter(Boolean).join(' ') || 'عميلة';
    const events = [
      ...bookings.map((b) => ({
        kind: 'booking' as const,
        id: `b-${b.id}`,
        title: `حجز جديد — ${b.items.map((i) => i.serviceName).join(' + ')}`,
        meta: `${name(b.customer)} · HW-${b.number}`,
        at: b.createdAt,
        amountHalalas: b.totalHalalas,
      })),
      ...cancels.map((b) => ({
        kind: 'cancel' as const,
        id: `c-${b.id}`,
        title: 'إلغاء حجز',
        meta: `HW-${b.number} · ${b.cancelledBy === 'admin' ? 'ألغته الإدارة' : 'ألغته العميلة'}`,
        at: b.cancelledAt!,
      })),
      ...joins.map((j) => ({ kind: 'join' as const, id: `j-${j.id}`, title: 'طلب انضمام خبيرة جديدة', meta: j.pageName, at: j.createdAt })),
      ...reviews.map((r) => ({ kind: 'review' as const, id: `r-${r.id}`, title: `تقييم جديد ★ ${r.rating}`, meta: `على ${r.expert.displayName}`, at: r.createdAt })),
      ...withdrawals.map((w) => ({
        kind: 'withdraw' as const,
        id: `w-${w.id}`,
        title: 'طلب سحب رصيد',
        meta: w.expert.displayName,
        at: w.createdAt,
        amountHalalas: w.amountHalalas,
      })),
    ];
    return events.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 6);
  }

  /** الإيرادات والعمولات — KPIs for a Riyadh month, 6-month trend, per-city split. */
  @RequirePermissions('FINANCE')
  @Get('revenue')
  async revenue(@Query({ schema: z.object({ month: ym.optional() }) }) q: { month?: string }) {
    const month = q.month ?? currentMonth();
    const from = monthStart(month);
    const to = monthStart(shiftMonth(month, 1));
    const inMonth = { gte: from, lt: to };
    const live = { status: { in: [...LIVE] }, createdAt: inMonth };
    const [money, refunds, byCity, cities, settings] = await Promise.all([
      this.commissionOf(live),
      this.prisma.booking.aggregate({ where: { refundHalalas: { gt: 0 }, cancelledAt: inMonth }, _sum: { refundHalalas: true } }),
      this.prisma.booking.findMany({ where: live, select: { cityId: true, ...COMMISSION_SELECT } }),
      this.prisma.city.findMany({ select: { id: true, nameAr: true } }),
      this.settings.get(),
    ]);
    const months: { key: string; valueHalalas: number; commissionHalalas: number }[] = [];
    const rows = await this.series('month', monthStart(shiftMonth(month, -5)));
    for (let i = 5; i >= 0; i--) {
      const key = shiftMonth(month, -i);
      const r = rows.find((x) => x.k === key);
      months.push({ key, valueHalalas: num(r?.v), commissionHalalas: num(r?.c) });
    }
    const perCity = new Map<string, { value: number; commission: number }>();
    for (const b of byCity) {
      const cur = perCity.get(b.cityId) ?? { value: 0, commission: 0 };
      perCity.set(b.cityId, { value: cur.value + b.subtotalHalalas, commission: cur.commission + bookingCommission(b) });
    }
    return {
      month,
      kpis: {
        bookingValueHalalas: money.value,
        commissionHalalas: money.commission,
        expertDuesHalalas: money.value - money.commission,
        refundsHalalas: refunds._sum.refundHalalas ?? 0,
        /** Coupon + points discounts (taken off deposits) — the platform's cost. */
        discountsHalalas: money.discounts,
        platformNetHalalas: money.commission - money.discounts,
      },
      months,
      byCity: [...perCity]
        .map(([id, v]) => ({ id, name: cities.find((c) => c.id === id)?.nameAr ?? id, valueHalalas: v.value, commissionHalalas: v.commission }))
        .sort((a, b) => b.valueHalalas - a.valueHalalas),
      settings: { commissionPct: settings.commissionPct, depositPct: settings.depositPct, updatedAt: settings.updatedAt },
    };
  }

  /** Commission per paid booking: collected (live) or refunded (cancelled with a refund). */
  @RequirePermissions('FINANCE')
  @Get('commission-log')
  async commissionLog(@Query({ schema: pagination.extend({ period: z.enum(['month', 'quarter', 'year']).default('month') }) }) q: z.infer<typeof pagination> & { period: 'month' | 'quarter' | 'year' }) {
    const m = currentMonth();
    const from = q.period === 'year' ? monthStart(`${m.slice(0, 4)}-01`) : monthStart(shiftMonth(m, q.period === 'quarter' ? -2 : 0));
    const where: Prisma.BookingWhereInput = {
      createdAt: { gte: from },
      OR: [{ status: { in: [...LIVE] } }, { status: 'CANCELLED', refundHalalas: { gt: 0 } }],
    };
    const [rows, total, money] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        ...paginate(q),
        select: {
          id: true,
          number: true,
          status: true,
          createdAt: true,
          subtotalHalalas: true,
          commissionPct: true,
          items: { orderBy: { startsAt: 'asc' }, select: { serviceName: true, priceHalalas: true, commissionPct: true, expert: { select: { displayName: true } } } },
        },
      }),
      this.prisma.booking.count({ where }),
      this.commissionOf({ createdAt: { gte: from }, status: { in: [...LIVE] } }),
    ]);
    return {
      items: rows.map((b) => {
        const refunded = b.status === 'CANCELLED';
        const commission = refunded ? 0 : bookingCommission(b);
        return {
          id: b.id,
          number: `HW-${b.number}`,
          expert: b.items[0]?.expert.displayName ?? '—',
          service: b.items.map((i) => i.serviceName).join(' + '),
          date: utcToRiyadh(b.createdAt).date,
          valueHalalas: b.subtotalHalalas,
          commissionHalalas: commission,
          expertDueHalalas: refunded ? 0 : b.subtotalHalalas - commission,
          status: refunded ? ('refunded' as const) : ('collected' as const),
        };
      }),
      total,
      page: q.page,
      pageSize: q.pageSize,
      totals: { valueHalalas: money.value, commissionHalalas: money.commission, expertDuesHalalas: money.value - money.commission },
    };
  }

  /** Refunds to customers (cancelled bookings with a refund, credited to the in-app wallet). */
  @RequirePermissions('FINANCE')
  @Get('refunds')
  async refunds(@Query({ schema: pagination }) q: z.infer<typeof pagination>) {
    const where: Prisma.BookingWhereInput = { refundHalalas: { gt: 0 } };
    const [rows, total] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        orderBy: { cancelledAt: 'desc' },
        ...paginate(q),
        select: { id: true, number: true, refundHalalas: true, cancelReason: true, cancelledBy: true, cancelledAt: true, customer: { select: { firstName: true, lastName: true } } },
      }),
      this.prisma.booking.count({ where }),
    ]);
    return {
      items: rows.map((b) => ({
        id: b.id,
        number: `HW-${b.number}`,
        customer: [b.customer.firstName, b.customer.lastName].filter(Boolean).join(' ') || 'عميلة',
        reason: b.cancelReason || (b.cancelledBy === 'admin' ? 'إلغاء من الإدارة' : 'إلغاء من العميلة'),
        amountHalalas: b.refundHalalas,
        // Refunds are credited to the wallet in the same transaction as the cancellation.
        status: 'refunded' as const,
        at: b.cancelledAt,
      })),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
  }

  /** Withdrawal requests with the account holder's name and current balance, plus summary cards. */
  @RequirePermissions('FINANCE')
  @Get('withdrawals')
  async withdrawals(@Query({ schema: pagination.extend({ status: z.enum(['PENDING', 'TRANSFERRED', 'REJECTED']).optional() }) }) q: z.infer<typeof pagination> & { status?: 'PENDING' | 'TRANSFERRED' | 'REJECTED' }) {
    const where: Prisma.WithdrawalWhereInput = { status: q.status };
    const monthFrom = monthStart(currentMonth());
    const [rows, total, pending, transferred, counts] = await Promise.all([
      this.prisma.withdrawal.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        ...paginate(q),
        select: {
          id: true,
          amountHalalas: true,
          feeHalalas: true,
          status: true,
          bankName: true,
          ibanLast4: true,
          createdAt: true,
          decidedAt: true,
          rejectReason: true,
          source: true,
          transferRef: true,
          receiptFileId: true,
          expert: { select: { userId: true, displayName: true, user: { select: { firstName: true, lastName: true, walletBalance: true } } } },
        },
      }),
      this.prisma.withdrawal.count({ where }),
      this.prisma.withdrawal.aggregate({ where: { status: 'PENDING' }, _count: { _all: true }, _sum: { amountHalalas: true } }),
      this.prisma.withdrawal.aggregate({ where: { status: 'TRANSFERRED', decidedAt: { gte: monthFrom } }, _count: { _all: true }, _sum: { amountHalalas: true } }),
      this.prisma.withdrawal.groupBy({ by: ['status'], _count: { _all: true } }),
    ]);
    const walletTotal = await this.prisma.user.aggregate({ where: { role: 'EXPERT' }, _sum: { walletBalance: true } });
    return {
      items: rows.map((w) => ({
        id: w.id,
        expertId: w.expert.userId,
        expert: w.expert.displayName,
        holder: [w.expert.user.firstName, w.expert.user.lastName].filter(Boolean).join(' ') || w.expert.displayName,
        amountHalalas: w.amountHalalas,
        feeHalalas: w.feeHalalas,
        balanceHalalas: w.expert.user.walletBalance,
        bankName: w.bankName,
        ibanLast4: w.ibanLast4,
        status: w.status,
        createdAt: w.createdAt,
        decidedAt: w.decidedAt,
        rejectReason: w.rejectReason,
        transferRef: w.transferRef,
        receiptFileId: w.receiptFileId,
        /** REQUEST = she asked; SCHEDULED = created by the payout schedule. */
        source: w.source,
      })),
      total,
      page: q.page,
      pageSize: q.pageSize,
      summary: {
        pending: { count: pending._count._all, amountHalalas: pending._sum.amountHalalas ?? 0 },
        transferredThisMonth: { count: transferred._count._all, amountHalalas: transferred._sum.amountHalalas ?? 0 },
        expertBalancesHalalas: walletTotal._sum.walletBalance ?? 0,
        counts: Object.fromEntries(counts.map((c) => [c.status, c._count._all])),
      },
    };
  }

  /** الخبيرات KPI cards + tab counts. */
  @RequirePermissions('EXPERTS')
  @Get('experts')
  async experts() {
    const monthFrom = monthStart(currentMonth());
    const [byStatus, rating, warnings, joined] = await Promise.all([
      this.prisma.expertProfile.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.expertProfile.aggregate({ _sum: { ratingSum: true, ratingCount: true } }),
      this.prisma.expertProfile.aggregate({ _sum: { warnings: true } }),
      this.prisma.expertProfile.count({ where: { createdAt: { gte: monthFrom } } }),
    ]);
    const counts = Object.fromEntries(byStatus.map((s) => [s.status, s._count._all])) as Record<string, number>;
    const rs = rating._sum.ratingSum ?? 0;
    const rc = rating._sum.ratingCount ?? 0;
    return {
      total: byStatus.reduce((s, b) => s + b._count._all, 0),
      active: counts.ACTIVE ?? 0,
      unavailable: counts.UNAVAILABLE ?? 0,
      suspended: counts.SUSPENDED ?? 0,
      avgRating: rc ? Math.round((rs / rc) * 10) / 10 : null,
      warnings: warnings._sum.warnings ?? 0,
      joinedThisMonth: joined,
    };
  }

  /** الحجوزات KPI cards + tab counts. "Today" = appointments starting today (Riyadh). */
  @RequirePermissions('BOOKINGS')
  @Get('bookings')
  async bookings() {
    const t0 = todayStart();
    const [today, yesterday, byStatus, cancelledThisMonth] = await Promise.all([
      this.prisma.booking.count({ where: { status: { not: 'CANCELLED' }, items: { some: { startsAt: { gte: t0, lt: addHours(t0, 24) } } } } }),
      this.prisma.booking.count({ where: { status: { not: 'CANCELLED' }, items: { some: { startsAt: { gte: addHours(t0, -24), lt: t0 } } } } }),
      this.prisma.booking.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.booking.count({ where: { status: 'CANCELLED', cancelledAt: { gte: monthStart(currentMonth()) } } }),
    ]);
    const c = Object.fromEntries(byStatus.map((s) => [s.status, s._count._all])) as Record<string, number>;
    return {
      today,
      todayDelta: today - yesterday,
      upcoming: (c.UPCOMING ?? 0) + (c.IN_PROGRESS ?? 0),
      pending: c.PENDING_PAYMENT ?? 0,
      completed: c.COMPLETED ?? 0,
      cancelled: c.CANCELLED ?? 0,
      cancelledThisMonth,
      total: byStatus.reduce((s, b) => s + b._count._all, 0),
    };
  }
}
