import { Body, Controller, Get, Module, Param, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';

import { CurrentUser, type UserPrincipal } from '../common/auth-context.js';
import { conflict, notFound } from '../common/errors.js';
import { longText, pagination, paginate, text, uuid } from '../common/schemas.js';
import { AdminAlertsService } from '../notifications/admin-alerts.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RealtimeService } from '../realtime/realtime.service.js';

const createBody = z.strictObject({ subject: text(100), bookingId: uuid.optional(), message: longText(2000) });
const messageBody = z.strictObject({ text: longText(2000) });

const SUMMARY = { id: true, subject: true, status: true, bookingId: true, createdAt: true, updatedAt: true } as const;

/** Customer side of support tickets. Every lookup includes customerId = caller (IDOR). */
@Controller('complaints')
export class ComplaintsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly adminAlerts: AdminAlertsService,
    private readonly realtime: RealtimeService,
  ) {}

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post()
  async create(@CurrentUser() user: UserPrincipal, @Body({ schema: createBody }) body: z.infer<typeof createBody>) {
    if (body.bookingId) {
      const booking = await this.prisma.booking.findFirst({ where: { id: body.bookingId, customerId: user.id }, select: { id: true } });
      if (!booking) throw notFound('booking_not_found', 'الحجز غير موجود');
    }
    const complaint = await this.prisma.complaint.create({
      data: {
        customerId: user.id,
        bookingId: body.bookingId,
        subject: body.subject,
        messages: { create: { fromKind: 'customer', fromId: user.id, text: body.message } },
      },
      select: SUMMARY,
    });
    this.realtime.complaintChanged(complaint.id, 'new');
    this.adminAlerts.fire('complaintNew', async () => {
      const c = await this.prisma.complaint.findUniqueOrThrow({
        where: { id: complaint.id },
        select: { id: true, subject: true, customer: { select: { firstName: true, lastName: true, role: true } } },
      });
      const expert = c.customer.role === 'EXPERT';
      const who = [c.customer.firstName, c.customer.lastName].filter(Boolean).join(' ') || (expert ? 'خبيرة' : 'عميلة');
      return [{ kind: 'complaint_new', title: `${expert ? 'تذكرة دعم من خبيرة' : 'شكوى جديدة'}: ${c.subject}`, body: `${who} — ${body.message}`, href: `/complaints?status=open&c=${c.id}`, dedupeKey: `complaint_new:${c.id}` }];
    });
    return complaint;
  }

  @Get()
  async list(@CurrentUser() user: UserPrincipal, @Query({ schema: pagination.strict() }) q: z.infer<typeof pagination>) {
    const where = { customerId: user.id };
    const [total, items] = await Promise.all([
      this.prisma.complaint.count({ where }),
      this.prisma.complaint.findMany({ where, orderBy: { updatedAt: 'desc' }, ...paginate(q), select: SUMMARY }),
    ]);
    return { total, page: q.page, pageSize: q.pageSize, items };
  }

  @Get(':id')
  async get(@CurrentUser() user: UserPrincipal, @Param('id', { schema: uuid }) id: string) {
    const complaint = await this.prisma.complaint.findFirst({
      where: { id, customerId: user.id },
      select: {
        ...SUMMARY,
        // Admin identities are not exposed — only "admin" as the sender.
        messages: { orderBy: { createdAt: 'asc' }, take: 200, select: { id: true, fromKind: true, text: true, createdAt: true } },
      },
    });
    if (!complaint) throw notFound();
    return complaint;
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':id/messages')
  async reply(
    @CurrentUser() user: UserPrincipal,
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: messageBody }) body: z.infer<typeof messageBody>,
  ) {
    const complaint = await this.prisma.complaint.findFirst({ where: { id, customerId: user.id }, select: { status: true } });
    if (!complaint) throw notFound();
    if (complaint.status === 'RESOLVED') throw conflict('complaint_resolved', 'تم إغلاق هذه الشكوى');
    const [message] = await this.prisma.$transaction([
      this.prisma.complaintMessage.create({
        data: { complaintId: id, fromKind: 'customer', fromId: user.id, text: body.text },
        select: { id: true, fromKind: true, text: true, createdAt: true },
      }),
      this.prisma.complaint.update({ where: { id }, data: { updatedAt: new Date() }, select: { id: true } }),
    ]);
    this.realtime.complaintChanged(id, 'message');
    this.adminAlerts.fire('complaintMessage', async () => {
      const c = await this.prisma.complaint.findUniqueOrThrow({ where: { id }, select: { subject: true, status: true, customer: { select: { role: true } } } });
      const tab = c.status === 'OPEN' ? 'open' : 'inProgress';
      return [{ kind: 'complaint_message', title: `رد جديد من ${c.customer.role === 'EXPERT' ? 'الخبيرة' : 'العميلة'}: ${c.subject}`, body: body.text, href: `/complaints?status=${tab}&c=${id}`, dedupeKey: `complaint_msg:${message.id}` }];
    });
    return message;
  }
}

@Module({ controllers: [ComplaintsController] })
export class ComplaintsModule {}
