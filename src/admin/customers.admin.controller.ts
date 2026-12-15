import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';

import { TokensService } from '../auth/tokens.service.js';
import { AuditService } from '../common/audit.service.js';
import {
  type AdminPrincipal,
  AdminApi,
  ClientInfo,
  CurrentAdmin,
  RequirePermissions,
} from '../common/auth-context.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { longText, paginate, pagination, searchText, slug, text, uuid } from '../common/schemas.js';
import { ComplaintStatus, UserStatus } from '../generated/prisma/enums.js';
import type { Prisma } from '../generated/prisma/client.js';
import { riyadhToUtc, utcToRiyadh } from '../common/time.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RealtimeService } from '../realtime/realtime.service.js';

/** UI statuses: "new" = active & registered this month (Riyadh), "active" = active & older, "blocked". */
const customerStatus = z.enum(['active', 'new', 'blocked']);
const customerFilters = z.object({
  status: customerStatus.optional(),
  city: slug.optional(),
  q: searchText,
  /** Registration month "YYYY-MM" (Riyadh time). */
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
});
const listCustomersQuery = pagination.extend(customerFilters.shape);
const reasonBody = z.strictObject({ reason: text(300) });

/** Start of the current month in Riyadh, as a UTC instant. */
const monthStart = (ym?: string) => riyadhToUtc(`${ym ?? utcToRiyadh(new Date()).date.slice(0, 7)}-01`, '00:00');
const nextMonth = (ym: string) => {
  const [y, m] = ym.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
};

@AdminApi()
@RequirePermissions('CUSTOMERS')
@Controller('admin/customers')
export class AdminCustomersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly tokens: TokensService,
  ) {}

  private where(f: z.infer<typeof customerFilters>): Prisma.UserWhereInput {
    const thisMonth = monthStart();
    const statusWhere: Prisma.UserWhereInput =
      f.status === 'blocked'
        ? { status: 'BLOCKED' }
        : f.status === 'new'
          ? { status: 'ACTIVE', createdAt: { gte: thisMonth } }
          : f.status === 'active'
            ? { status: 'ACTIVE', createdAt: { lt: thisMonth } }
            : {};
    return {
      role: 'CUSTOMER',
      // Accounts their owners deleted aren't customers any more (their bookings stay in the bookings pages).
      deletedAt: null,
      cityId: f.city,
      AND: [
        statusWhere,
        f.month ? { createdAt: { gte: monthStart(f.month), lt: monthStart(nextMonth(f.month)) } } : {},
        f.q
          ? {
              OR: [
                { phone: { contains: f.q.replace(/^0/, '') } },
                { firstName: { contains: f.q, mode: 'insensitive' } },
                { lastName: { contains: f.q, mode: 'insensitive' } },
              ],
            }
          : {},
      ],
    };
  }

  /** Spend (completed bookings) and latest booking for a page of customers — two grouped queries, no N+1. */
  private async bookingFacts(ids: string[]) {
    if (!ids.length) return { spend: new Map<string, number>(), last: new Map<string, { at: Date; status: string }>() };
    const [spend, last] = await Promise.all([
      this.prisma.booking.groupBy({ by: ['customerId'], where: { customerId: { in: ids }, status: 'COMPLETED' }, _sum: { totalHalalas: true } }),
      this.prisma.booking.findMany({
        where: { customerId: { in: ids } },
        orderBy: { createdAt: 'desc' },
        distinct: ['customerId'],
        select: { customerId: true, status: true, createdAt: true, items: { orderBy: { startsAt: 'asc' }, take: 1, select: { startsAt: true } } },
      }),
    ]);
    return {
      spend: new Map(spend.map((r) => [r.customerId, r._sum.totalHalalas ?? 0])),
      last: new Map(last.map((b) => [b.customerId, { at: b.items[0]?.startsAt ?? b.createdAt, status: b.status }])),
    };
  }

  @Get()
  async list(@Query({ schema: listCustomersQuery }) q: z.infer<typeof listCustomersQuery>) {
    const where = this.where(q);
    const [items, total] = await this.prisma.$transaction([
      this.prisma.user.findMany({
        where,
        ...paginate(q),
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          phone: true,
          firstName: true,
          lastName: true,
          cityId: true,
          status: true,
          loyaltyPoints: true,
          createdAt: true,
          _count: { select: { bookings: true } },
        },
      }),
      this.prisma.user.count({ where }),
    ]);
    const facts = await this.bookingFacts(items.map((i) => i.id));
    return {
      items: items.map(({ _count, ...c }) => ({
        ...c,
        bookingsCount: _count.bookings,
        spendHalalas: facts.spend.get(c.id) ?? 0,
        lastBooking: facts.last.get(c.id) ?? null,
      })),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
  }

  /** KPI cards + tab counts + filter options. */
  @Get('stats')
  async stats() {
    const thisMonth = monthStart();
    const base = { role: 'CUSTOMER' as const, deletedAt: null };
    const [total, blocked, newActive, newThisMonth, repeat, months] = await Promise.all([
      this.prisma.user.count({ where: base }),
      this.prisma.user.count({ where: { ...base, status: 'BLOCKED' } }),
      this.prisma.user.count({ where: { ...base, status: 'ACTIVE', createdAt: { gte: thisMonth } } }),
      this.prisma.user.count({ where: { ...base, createdAt: { gte: thisMonth } } }),
      this.prisma.booking.groupBy({
        by: ['customerId'],
        where: { status: { in: ['UPCOMING', 'IN_PROGRESS', 'COMPLETED'] }, customer: { role: 'CUSTOMER' } },
        having: { customerId: { _count: { gte: 2 } } },
      }),
      // Registration months for the filter (Riyadh = UTC+3). Parameter-free tagged template → no injection surface.
      this.prisma.$queryRaw<{ ym: string }[]>`
        SELECT DISTINCT to_char("createdAt" + interval '3 hours', 'YYYY-MM') AS ym
        FROM "User" WHERE role = 'CUSTOMER' ORDER BY ym DESC LIMIT 24`,
    ]);
    return {
      total,
      active: total - blocked - newActive,
      new: newActive,
      blocked,
      newThisMonth,
      repeatPct: total ? Math.round((repeat.length / total) * 100) : 0,
      registrationMonths: months.map((m) => m.ym),
    };
  }

  /** CSV export of the current filter (max 5,000 rows). Personal data leaving the system → audit-logged. */
  @Get('export')
  @RequirePermissions('EXPORT_DATA')
  async export(
    @Query({ schema: customerFilters }) f: z.infer<typeof customerFilters>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    const rows = await this.prisma.user.findMany({
      where: this.where(f),
      orderBy: { createdAt: 'desc' },
      take: 5000,
      select: { id: true, phone: true, firstName: true, lastName: true, cityId: true, status: true, loyaltyPoints: true, createdAt: true, _count: { select: { bookings: true } } },
    });
    const facts = await this.bookingFacts(rows.map((r) => r.id));
    await this.audit.log(admin, { action: 'customers_exported', area: 'customers', meta: { count: rows.length, filters: f }, ip: client.ip });
    return rows.map(({ _count, ...c }) => ({
      ...c,
      bookingsCount: _count.bookings,
      spendHalalas: facts.spend.get(c.id) ?? 0,
      lastBooking: facts.last.get(c.id) ?? null,
    }));
  }

  /**
   * ملف العميلة: profile + money summary + recent bookings, wallet ledger, complaints, reviews and the
   * admin actions taken on the account (block/unblock history from the audit log).
   */
  @Get(':id')
  async get(@Param('id', { schema: uuid }) id: string) {
    const customer = await this.prisma.user.findFirst({
      where: { id, role: 'CUSTOMER' },
      select: {
        id: true,
        phone: true,
        firstName: true,
        lastName: true,
        cityId: true,
        status: true,
        walletBalance: true,
        loyaltyPoints: true,
        createdAt: true,
        _count: { select: { bookings: true, complaints: true, reviews: true, redemptions: true } },
      },
    });
    if (!customer) throw notFound();

    const [byStatus, bookings, wallet, complaints, reviews, history, lastSession, points] = await Promise.all([
      this.prisma.booking.groupBy({
        by: ['status'],
        where: { customerId: id },
        _count: { _all: true },
        _sum: { totalHalalas: true, discountHalalas: true, refundHalalas: true },
      }),
      this.prisma.booking.findMany({
        where: { customerId: id },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: {
          id: true,
          number: true,
          status: true,
          totalHalalas: true,
          cityId: true,
          createdAt: true,
          items: {
            orderBy: { startsAt: 'asc' },
            select: { serviceName: true, startsAt: true, status: true, expert: { select: { userId: true, displayName: true } } },
          },
        },
      }),
      this.prisma.walletTxn.findMany({
        where: { userId: id },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: { id: true, kind: true, amountHalalas: true, note: true, createdAt: true },
      }),
      this.prisma.complaint.findMany({
        where: { customerId: id },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: { id: true, subject: true, status: true, createdAt: true, booking: { select: { number: true } } },
      }),
      this.prisma.review.findMany({
        where: { customerId: id },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: {
          id: true,
          rating: true,
          text: true,
          hidden: true,
          createdAt: true,
          expert: { select: { displayName: true } },
          item: { select: { serviceName: true } },
        },
      }),
      this.prisma.auditLog.findMany({
        where: { area: 'customers', targetType: 'user', targetId: id },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: { id: true, action: true, meta: true, createdAt: true, admin: { select: { name: true } } },
      }),
      this.prisma.session.findFirst({ where: { userId: id }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
      this.prisma.pointsTxn.findMany({
        where: { userId: id },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: { id: true, kind: true, points: true, balanceAfter: true, note: true, createdAt: true },
      }),
    ]);

    const statusCount = (s: string) => byStatus.find((b) => b.status === s)?._count._all ?? 0;
    const { _count, ...rest } = customer;
    return {
      ...rest,
      lastLoginAt: lastSession?.createdAt ?? null,
      counts: {
        bookings: _count.bookings,
        completed: statusCount('COMPLETED'),
        upcoming: statusCount('UPCOMING') + statusCount('IN_PROGRESS'),
        cancelled: statusCount('CANCELLED'),
        complaints: _count.complaints,
        reviews: _count.reviews,
        couponsUsed: _count.redemptions,
      },
      spendHalalas: byStatus.find((b) => b.status === 'COMPLETED')?._sum.totalHalalas ?? 0,
      savedHalalas: byStatus.reduce((a, b) => a + (b._sum.discountHalalas ?? 0), 0),
      refundedHalalas: byStatus.reduce((a, b) => a + (b._sum.refundHalalas ?? 0), 0),
      bookings: bookings.map(({ items, ...b }) => ({
        ...b,
        startsAt: items[0]?.startsAt ?? null,
        services: items.map((i) => ({ name: i.serviceName, status: i.status, expertId: i.expert.userId, expertName: i.expert.displayName })),
      })),
      wallet,
      points,
      complaints: complaints.map(({ booking, ...c }) => ({ ...c, bookingNumber: booking?.number ?? null })),
      reviews: reviews.map(({ expert, item, ...r }) => ({ ...r, expertName: expert.displayName, serviceName: item.serviceName })),
      history: history.map(({ admin, meta, ...h }) => ({
        ...h,
        adminName: admin?.name ?? null,
        reason: meta && typeof meta === 'object' && !Array.isArray(meta) && typeof meta.reason === 'string' ? meta.reason : null,
      })),
    };
  }

  @Post(':id/block')
  @RequirePermissions('BLOCK_ACCOUNTS')
  @HttpCode(200)
  async block(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: reasonBody }) body: z.infer<typeof reasonBody>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    await this.setStatus(id, 'BLOCKED', admin, client, body.reason);
    await this.tokens.revokeAll('user', id, 'blocked');
    return { id, status: 'BLOCKED' };
  }

  @Post(':id/unblock')
  @RequirePermissions('BLOCK_ACCOUNTS')
  @HttpCode(200)
  async unblock(@Param('id', { schema: uuid }) id: string, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    await this.setStatus(id, 'ACTIVE', admin, client);
    return { id, status: 'ACTIVE' };
  }

  private setStatus(id: string, status: UserStatus, admin: AdminPrincipal, client: ClientInfo, reason?: string) {
    return this.prisma.$transaction(async (tx) => {
      // A deleted account stays blocked for good (its owner removed it; there's nobody to unblock).
      const res = await tx.user.updateMany({ where: { id, role: 'CUSTOMER', deletedAt: null }, data: { status } });
      if (res.count !== 1) throw notFound();
      await this.audit.log(
        admin,
        { action: status === 'BLOCKED' ? 'customer_blocked' : 'customer_unblocked', area: 'customers', targetType: 'user', targetId: id, meta: { reason: reason ?? null }, ip: client.ip },
        tx,
      );
    });
  }
}

const listComplaintsQuery = pagination.extend({
  status: z.enum(ComplaintStatus).optional(),
  /** "me" = assigned to the caller, "none" = nobody follows it yet, or an admin id. */
  assignee: z.union([z.enum(['me', 'none']), uuid]).optional(),
});
const assignBody = z.strictObject({ adminId: uuid.nullable() });
const ASSIGNEE = { select: { id: true, name: true } } as const;

/** Booking context shown next to a complaint: service, expert and deposit (first item of the booking). */
const COMPLAINT_BOOKING = {
  select: {
    id: true,
    number: true,
    status: true,
    depositHalalas: true,
    items: { orderBy: { startsAt: 'asc' as const }, take: 1, select: { serviceName: true, expert: { select: { userId: true, displayName: true } } } },
  },
};
const messageBody = z.strictObject({ text: longText(2000) });
const complaintStatusBody = z.strictObject({ status: z.enum(ComplaintStatus) });

@AdminApi()
@RequirePermissions('COMPLAINTS')
@Controller('admin/complaints')
export class AdminComplaintsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly realtime: RealtimeService,
  ) {}

  @Get()
  async list(@Query({ schema: listComplaintsQuery }) q: z.infer<typeof listComplaintsQuery>, @CurrentAdmin() admin: AdminPrincipal) {
    const where: Prisma.ComplaintWhereInput = {
      status: q.status,
      ...(q.assignee === 'me' ? { assignedToId: admin.id } : q.assignee === 'none' ? { assignedToId: null } : q.assignee ? { assignedToId: q.assignee } : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.complaint.findMany({
        where,
        ...paginate(q),
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          subject: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          assignedAt: true,
          firstResponseAt: true,
          assignedTo: ASSIGNEE,
          customer: { select: { id: true, phone: true, firstName: true, lastName: true, role: true } },
          booking: COMPLAINT_BOOKING,
          _count: { select: { messages: true } },
        },
      }),
      this.prisma.complaint.count({ where }),
    ]);
    return { items, total, page: q.page, pageSize: q.pageSize };
  }

  /** Tab counts + KPIs. Resolution time uses updatedAt of resolved complaints (set when the status changes). */
  @Get('stats')
  async stats(@CurrentAdmin() admin: AdminPrincipal) {
    const monthStart = riyadhToUtc(`${utcToRiyadh(new Date()).date.slice(0, 7)}-01`, '00:00');
    const [byStatus, resolvedThisMonth, resolution, rating, firstResponse, unassigned, mine] = await Promise.all([
      this.prisma.complaint.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.complaint.count({ where: { status: 'RESOLVED', updatedAt: { gte: monthStart } } }),
      // Parameter-free tagged template → no injection surface.
      this.prisma.$queryRaw<{ hours: number | null }[]>`
        SELECT AVG(EXTRACT(EPOCH FROM ("updatedAt" - "createdAt")) / 3600)::float AS hours
        FROM "Complaint" WHERE status = 'RESOLVED'`,
      this.prisma.review.aggregate({ where: { hidden: false }, _avg: { rating: true }, _count: { _all: true } }),
      this.prisma.$queryRaw<{ hours: number | null }[]>`
        SELECT AVG(EXTRACT(EPOCH FROM ("firstResponseAt" - "createdAt")) / 3600)::float AS hours
        FROM "Complaint" WHERE "firstResponseAt" IS NOT NULL`,
      this.prisma.complaint.count({ where: { assignedToId: null, status: { not: 'RESOLVED' } } }),
      this.prisma.complaint.count({ where: { assignedToId: admin.id, status: { not: 'RESOLVED' } } }),
    ]);
    const count = (s: ComplaintStatus) => byStatus.find((b) => b.status === s)?._count._all ?? 0;
    const hours = resolution[0]?.hours;
    return {
      open: count('OPEN'),
      inProgress: count('IN_PROGRESS'),
      resolved: count('RESOLVED'),
      resolvedThisMonth,
      avgResolutionHours: hours == null ? null : Math.round(hours * 10) / 10,
      avgRating: rating._avg.rating == null ? null : Math.round(rating._avg.rating * 10) / 10,
      ratingCount: rating._count._all,
      /** Average time from a complaint to the first admin reply. */
      avgFirstResponseHours: firstResponse[0]?.hours == null ? null : Math.round(firstResponse[0].hours * 10) / 10,
      unassignedOpen: unassigned,
      mineOpen: mine,
    };
  }

  /** Staff who can follow up complaints (active admins with the CUSTOMERS permission). */
  @Get('assignees')
  async assignees() {
    const admins = await this.prisma.adminUser.findMany({
      where: { status: 'ACTIVE', role: { permissions: { has: 'COMPLAINTS' } } },
      orderBy: { name: 'asc' },
      select: { id: true, name: true },
    });
    return admins;
  }

  @Get(':id')
  async get(@Param('id', { schema: uuid }) id: string) {
    const complaint = await this.prisma.complaint.findUnique({
      where: { id },
      select: {
        id: true,
        subject: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        assignedAt: true,
        firstResponseAt: true,
        assignedTo: ASSIGNEE,
        customer: { select: { id: true, phone: true, firstName: true, lastName: true, role: true } },
        booking: COMPLAINT_BOOKING,
        messages: { orderBy: { createdAt: 'asc' }, select: { id: true, fromKind: true, text: true, createdAt: true } },
      },
    });
    if (!complaint) throw notFound();
    return complaint;
  }

  @Post(':id/messages')
  @RequirePermissions('REPLY_COMPLAINTS')
  addMessage(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: messageBody }) body: z.infer<typeof messageBody>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const complaint = await tx.complaint.findUnique({ where: { id }, select: { customerId: true } });
      if (!complaint) throw notFound();
      const msg = await tx.complaintMessage.create({
        data: { complaintId: id, fromKind: 'admin', fromId: admin.id, text: body.text },
        select: { id: true, fromKind: true, text: true, createdAt: true },
      });
      await tx.complaint.updateMany({ where: { id, status: 'OPEN' }, data: { status: 'IN_PROGRESS' } });
      // First reply → response time; a complaint nobody owned becomes the replier's.
      await tx.complaint.updateMany({ where: { id, firstResponseAt: null }, data: { firstResponseAt: new Date() } });
      await tx.complaint.updateMany({ where: { id, assignedToId: null }, data: { assignedToId: admin.id, assignedAt: new Date() } });
      await this.audit.log(admin, { action: 'complaint_reply', area: 'complaints', targetType: 'complaint', targetId: id, ip: client.ip }, tx);
      return { msg, customerId: complaint.customerId };
    }).then(({ msg, customerId }) => {
      this.notifications.complaintReplied(id, body.text);
      this.realtime.ticketChanged(customerId, id);
      this.realtime.complaintChanged(id, 'message');
      return msg;
    });
  }

  /** Assign (or un-assign with null) the staff member following this complaint. */
  @Patch(':id/assign')
  assign(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: assignBody }) body: z.infer<typeof assignBody>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      if (body.adminId) {
        const ok = await tx.adminUser.count({ where: { id: body.adminId, status: 'ACTIVE', role: { permissions: { has: 'COMPLAINTS' } } } });
        if (!ok) throw badRequest('invalid_assignee', 'هذا المستخدم لا يملك صلاحية متابعة الشكاوى');
      }
      const res = await tx.complaint.updateMany({
        where: { id },
        data: { assignedToId: body.adminId, assignedAt: body.adminId ? new Date() : null },
      });
      if (res.count !== 1) throw notFound();
      await this.audit.log(
        admin,
        { action: 'complaint_assigned', area: 'complaints', targetType: 'complaint', targetId: id, meta: { to: body.adminId }, ip: client.ip },
        tx,
      );
      return tx.complaint.findUniqueOrThrow({ where: { id }, select: { id: true, assignedAt: true, assignedTo: ASSIGNEE } });
    }).then((r) => {
      this.realtime.complaintChanged(id, 'assigned');
      return r;
    });
  }

  @Patch(':id')
  @RequirePermissions('REPLY_COMPLAINTS')
  setStatus(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: complaintStatusBody }) body: z.infer<typeof complaintStatusBody>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const res = await tx.complaint.updateMany({ where: { id }, data: { status: body.status } });
      if (res.count !== 1) throw notFound();
      await this.audit.log(admin, { action: 'complaint_status', area: 'complaints', targetType: 'complaint', targetId: id, meta: { status: body.status }, ip: client.ip }, tx);
      const { customerId } = await tx.complaint.findUniqueOrThrow({ where: { id }, select: { customerId: true } });
      return { id, status: body.status, customerId };
    }).then(({ customerId, ...r }) => {
      this.realtime.ticketChanged(customerId, id);
      this.realtime.complaintChanged(id, 'status');
      if (body.status === 'RESOLVED') this.notifications.complaintResolved(id);
      return r;
    });
  }
}

const reviewBody = z.strictObject({ hidden: z.boolean() });

@AdminApi()
@RequirePermissions('REVIEWS')
@Controller('admin/reviews')
export class AdminReviewsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Latest reviews (incl. hidden ones, flagged) for moderation. Customer shown by name only. */
  @Get()
  async list(@Query({ schema: pagination }) q: z.infer<typeof pagination>) {
    const [items, total] = await this.prisma.$transaction([
      this.prisma.review.findMany({
        orderBy: { createdAt: 'desc' },
        ...paginate(q),
        select: {
          id: true,
          rating: true,
          text: true,
          hidden: true,
          createdAt: true,
          customer: { select: { firstName: true, lastName: true } },
          expert: { select: { userId: true, displayName: true } },
          item: { select: { serviceName: true } },
        },
      }),
      this.prisma.review.count(),
    ]);
    return { items, total, page: q.page, pageSize: q.pageSize };
  }

  @Patch(':id')
  setHidden(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: reviewBody }) body: z.infer<typeof reviewBody>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const review = await tx.review.findUnique({ where: { id }, select: { expertId: true, rating: true, hidden: true } });
      if (!review) throw notFound();
      // Compare-and-set on `hidden`: concurrent toggles can't count a rating twice.
      const flipped = await tx.review.updateMany({ where: { id, hidden: !body.hidden }, data: { hidden: body.hidden } });
      if (flipped.count !== 1) throw conflict('no_change', 'حالة التقييم لم تتغير');
      const sign = body.hidden ? -1 : 1;
      await tx.expertProfile.update({
        where: { userId: review.expertId },
        data: { ratingSum: { increment: sign * review.rating }, ratingCount: { increment: sign } },
      });
      await this.audit.log(admin, { action: body.hidden ? 'review_hidden' : 'review_shown', area: 'experts', targetType: 'review', targetId: id, ip: client.ip }, tx);
      return { id, hidden: body.hidden };
    });
  }
}
