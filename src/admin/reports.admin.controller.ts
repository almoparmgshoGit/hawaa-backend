import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';

import { AuditService } from '../common/audit.service.js';
import { type AdminPrincipal, AdminApi, ClientInfo, CurrentAdmin } from '../common/auth-context.js';
import { badRequest, forbidden } from '../common/errors.js';
import { dateKey } from '../common/schemas.js';
import { riyadhToUtc, utcToRiyadh } from '../common/time.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { bookingCommission, itemCommission } from '../common/commission.js';

/** Rows per export — enough for a year of a growing platform; narrower ranges for more. */
const MAX_ROWS = 10_000;
const MAX_RANGE_DAYS = 366;

const KINDS = ['sales', 'expert_dues', 'refunds', 'withdrawals', 'ratings'] as const;
type Kind = (typeof KINDS)[number];

const reportQuery = z.object({ kind: z.enum(KINDS), from: dateKey, to: dateKey });

const name = (p: { firstName: string | null; lastName: string | null } | null | undefined, fallback: string) =>
  (p && [p.firstName, p.lastName].filter(Boolean).join(' ')) || fallback;
const day = (d: Date | null) => (d ? utcToRiyadh(d).date : '');

/**
 * التقارير (requirements §6–7): bookings/sales, commissions, expert dues, refunds, payouts and ratings for any date range
 * (Riyadh calendar), as rows the dashboard turns into CSV. Money in halalas. Each export is audit-logged
 * (financial and personal data leaving the system). Ratings need EXPERTS; everything else FINANCE.
 */
@AdminApi()
@Controller('admin/reports')
export class AdminReportsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  async report(@Query({ schema: reportQuery }) q: z.infer<typeof reportQuery>, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    // Permission depends on the report → checked here (the route itself only needs a signed-in admin).
    if (!admin.permissions.includes(q.kind === 'ratings' ? 'EXPERTS' : 'FINANCE')) throw forbidden();
    const from = riyadhToUtc(q.from, '00:00');
    const to = new Date(riyadhToUtc(q.to, '00:00').getTime() + 86_400_000);
    if (to <= from) throw badRequest('invalid_range', 'تاريخ النهاية قبل تاريخ البداية');
    if ((to.getTime() - from.getTime()) / 86_400_000 > MAX_RANGE_DAYS) throw badRequest('range_too_long', 'أقصى مدة للتقرير سنة واحدة');
    const range = { gte: from, lt: to };

    const result = await this.build(q.kind, range);
    await this.audit.log(admin, { action: 'report_exported', area: 'reports', meta: { kind: q.kind, from: q.from, to: q.to, rows: result.rows.length }, ip: client.ip });
    return { kind: q.kind, from: q.from, to: q.to, ...result, truncated: result.rows.length >= MAX_ROWS };
  }

  private async build(kind: Kind, range: { gte: Date; lt: Date }) {
    switch (kind) {
      case 'sales':
        return this.sales(range);
      case 'expert_dues':
        return this.expertDues(range);
      case 'refunds':
        return this.refunds(range);
      case 'withdrawals':
        return this.withdrawals(range);
      case 'ratings':
        return this.ratings(range);
    }
  }

  /** One row per booking created in the range (paid ones), with the commission frozen on it. */
  private async sales(range: { gte: Date; lt: Date }) {
    const rows = await this.prisma.booking.findMany({
      where: { createdAt: range, status: { not: 'PENDING_PAYMENT' }, payments: { some: { status: { in: ['PAID', 'REFUNDED'] } } } },
      orderBy: { createdAt: 'asc' },
      take: MAX_ROWS,
      select: {
        number: true,
        status: true,
        createdAt: true,
        cityId: true,
        subtotalHalalas: true,
        discountHalalas: true,
        pointsHalalas: true,
        totalHalalas: true,
        depositHalalas: true,
        refundHalalas: true,
        commissionPct: true,
        customer: { select: { firstName: true, lastName: true } },
        items: { orderBy: { startsAt: 'asc' }, select: { serviceName: true, priceHalalas: true, commissionPct: true, expert: { select: { displayName: true } } } },
        payments: { where: { status: { in: ['PAID', 'REFUNDED'] } }, select: { provider: true, providerRef: true, amountHalalas: true, paidAt: true } },
      },
    });
    let total = 0;
    let commission = 0;
    let refunds = 0;
    let discounts = 0;
    const out = rows.map((b) => {
      const cancelled = b.status === 'CANCELLED';
      const c = cancelled ? 0 : bookingCommission(b);
      if (!cancelled) {
        total += b.subtotalHalalas;
        discounts += b.discountHalalas + b.pointsHalalas;
        commission += c;
      }
      refunds += b.refundHalalas;
      return {
        number: `HW-${b.number}`,
        date: day(b.createdAt),
        city: b.cityId,
        customer: name(b.customer, 'عميلة'),
        experts: [...new Set(b.items.map((i) => i.expert.displayName))].join(' + '),
        services: b.items.map((i) => i.serviceName).join(' + '),
        status: b.status,
        subtotalHalalas: b.subtotalHalalas,
        discountHalalas: b.discountHalalas + b.pointsHalalas,
        totalHalalas: b.totalHalalas,
        depositHalalas: b.depositHalalas,
        commissionPct: b.commissionPct,
        commissionHalalas: c,
        expertDueHalalas: cancelled ? 0 : b.subtotalHalalas - c,
        // Discounts are taken off the deposit and borne by the platform.
        platformNetHalalas: cancelled ? 0 : c - b.discountHalalas - b.pointsHalalas,
        refundHalalas: b.refundHalalas,
        paymentRef: b.payments.map((p) => `${p.provider}:${p.providerRef ?? ''}`).join(' '),
        paidAt: day(b.payments[0]?.paidAt ?? null),
      };
    });
    return {
      rows: out,
      totals: { bookingValueHalalas: total, commissionHalalas: commission, expertDuesHalalas: total - commission, discountsHalalas: discounts, platformNetHalalas: commission - discounts, refundsHalalas: refunds },
    };
  }

  /**
   * كشف مستحقات الخبيرات: per expert, for services completed in the range — value, commission, her share credited to the
   * wallet — plus payouts transferred in the range and her balance today (what the platform still owes her).
   */
  private async expertDues(range: { gte: Date; lt: Date }) {
    const [items, payouts, experts] = await Promise.all([
      this.prisma.bookingItem.findMany({
        where: { status: 'COMPLETED', completedAt: range },
        select: { expertId: true, priceHalalas: true, commissionPct: true, booking: { select: { subtotalHalalas: true, totalHalalas: true, commissionPct: true } } },
      }),
      this.prisma.withdrawal.groupBy({ by: ['expertId'], where: { status: 'TRANSFERRED', decidedAt: range }, _sum: { amountHalalas: true, feeHalalas: true }, _count: { _all: true } }),
      this.prisma.expertProfile.findMany({ select: { userId: true, displayName: true, payoutBankName: true, payoutIbanLast4: true, user: { select: { walletBalance: true } } } }),
    ]);
    const earned = await this.prisma.walletTxn.groupBy({ by: ['userId'], where: { kind: 'BOOKING_EARNING', createdAt: range }, _sum: { amountHalalas: true } });
    const acc = new Map<string, { services: number; value: number; commission: number }>();
    for (const i of items) {
      const value = i.priceHalalas;
      const a = acc.get(i.expertId) ?? { services: 0, value: 0, commission: 0 };
      a.services += 1;
      a.value += value;
      a.commission += itemCommission(i, i.booking.commissionPct);
      acc.set(i.expertId, a);
    }
    const rows = experts
      .map((e) => {
        const a = acc.get(e.userId);
        const p = payouts.find((x) => x.expertId === e.userId);
        const credited = earned.find((x) => x.userId === e.userId)?._sum.amountHalalas ?? 0;
        return {
          expert: e.displayName,
          bank: e.payoutBankName ?? '',
          ibanLast4: e.payoutIbanLast4 ?? '',
          completedServices: a?.services ?? 0,
          serviceValueHalalas: a?.value ?? 0,
          commissionHalalas: a?.commission ?? 0,
          /** Her share paid into the wallet in the range (the rest of the price she collects from the customer at the visit). */
          creditedHalalas: credited,
          payoutsCount: p?._count._all ?? 0,
          transferredHalalas: (p?._sum.amountHalalas ?? 0) - (p?._sum.feeHalalas ?? 0),
          balanceTodayHalalas: e.user.walletBalance,
        };
      })
      .filter((r) => r.completedServices || r.creditedHalalas || r.payoutsCount || r.balanceTodayHalalas)
      .sort((x, y) => y.serviceValueHalalas - x.serviceValueHalalas);
    const sum = (k: keyof (typeof rows)[number]) => rows.reduce((s, r) => s + (r[k] as number), 0);
    return {
      rows,
      totals: {
        serviceValueHalalas: sum('serviceValueHalalas'),
        commissionHalalas: sum('commissionHalalas'),
        creditedHalalas: sum('creditedHalalas'),
        transferredHalalas: sum('transferredHalalas'),
        balancesHalalas: sum('balanceTodayHalalas'),
      },
    };
  }

  private async refunds(range: { gte: Date; lt: Date }) {
    const rows = await this.prisma.bookingItem.findMany({
      where: { status: 'CANCELLED', cancelledAt: range, refundHalalas: { gt: 0 } },
      orderBy: { cancelledAt: 'asc' },
      take: MAX_ROWS,
      select: {
        serviceName: true,
        cancelledAt: true,
        cancelledBy: true,
        cancelReason: true,
        refundHalalas: true,
        expert: { select: { displayName: true } },
        booking: { select: { number: true, customer: { select: { firstName: true, lastName: true } } } },
      },
    });
    const out = rows.map((r) => ({
      number: `HW-${r.booking.number}`,
      date: day(r.cancelledAt),
      customer: name(r.booking.customer, 'عميلة'),
      expert: r.expert.displayName,
      service: r.serviceName,
      cancelledBy: r.cancelledBy ?? '',
      reason: r.cancelReason ?? '',
      refundHalalas: r.refundHalalas,
      refundedTo: 'wallet',
    }));
    return { rows: out, totals: { refundsHalalas: out.reduce((s, r) => s + r.refundHalalas, 0) } };
  }

  private async withdrawals(range: { gte: Date; lt: Date }) {
    const rows = await this.prisma.withdrawal.findMany({
      where: { createdAt: range },
      orderBy: { createdAt: 'asc' },
      take: MAX_ROWS,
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
        transferRef: true,
        expert: { select: { displayName: true } },
      },
    });
    const out = rows.map((w) => ({
      id: w.id.slice(0, 8),
      expert: w.expert.displayName,
      requested: day(w.createdAt),
      amountHalalas: w.amountHalalas,
      feeHalalas: w.feeHalalas,
      netHalalas: w.amountHalalas - w.feeHalalas,
      bank: w.bankName,
      ibanLast4: w.ibanLast4,
      status: w.status,
      decided: day(w.decidedAt),
      transferRef: w.transferRef ?? '',
      rejectReason: w.rejectReason ?? '',
    }));
    return {
      rows: out,
      totals: { transferredHalalas: out.filter((r) => r.status === 'TRANSFERRED').reduce((s, r) => s + r.netHalalas, 0) },
    };
  }

  /** Reviews given in the range, per expert. */
  private async ratings(range: { gte: Date; lt: Date }) {
    const groups = await this.prisma.review.groupBy({
      by: ['expertId', 'hidden'],
      where: { createdAt: range },
      _count: { _all: true },
      _sum: { rating: true },
    });
    const experts = await this.prisma.expertProfile.findMany({
      where: { userId: { in: [...new Set(groups.map((g) => g.expertId))] } },
      select: { userId: true, displayName: true, ratingSum: true, ratingCount: true },
    });
    const rows = experts
      .map((e) => {
        const visible = groups.find((g) => g.expertId === e.userId && !g.hidden);
        const hidden = groups.find((g) => g.expertId === e.userId && g.hidden);
        const count = visible?._count._all ?? 0;
        return {
          expert: e.displayName,
          reviews: count,
          average: count ? Math.round(((visible?._sum.rating ?? 0) / count) * 10) / 10 : null,
          hiddenReviews: hidden?._count._all ?? 0,
          allTimeAverage: e.ratingCount ? Math.round((e.ratingSum / e.ratingCount) * 10) / 10 : null,
        };
      })
      .sort((a, b) => b.reviews - a.reviews);
    return { rows, totals: { reviews: rows.reduce((s, r) => s + r.reviews, 0) } };
  }
}
