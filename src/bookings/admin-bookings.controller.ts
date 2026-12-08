import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';

import { type AdminPrincipal, AdminApi, ClientInfo, CurrentAdmin, RequirePermissions } from '../common/auth-context.js';
import { AuditService } from '../common/audit.service.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { dateKey, halalas, paginate, pagination, searchText, slotKey, slug, text, uuid } from '../common/schemas.js';
import { addHours, riyadhToUtc, utcToRiyadh } from '../common/time.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { bookingNumber, BookingsService } from './bookings.service.js';

const listSchema = pagination.extend({
  /** UI tabs: upcoming = UPCOMING + IN_PROGRESS, pending = PENDING_PAYMENT. */
  tab: z.enum(['upcoming', 'awaiting', 'declined', 'pending', 'completed', 'cancelled', 'overdue']).optional(),
  status: z.enum(['PENDING_PAYMENT', 'UPCOMING', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED']).optional(),
  cityId: slug.optional(),
  category: slug.optional(),
  /** Appointment date range relative to today (Riyadh). */
  range: z.enum(['today', 'week', 'month']).optional(),
  from: dateKey.optional(),
  to: dateKey.optional(),
  /** Booking number ("HW-2058", "2058") or customer name. */
  q: searchText,
});

/** overdue = a service ended (+ grace) and the expert never confirmed it — selected by id, see overdueBookingIds(). */
const TAB_STATUS = {
  overdue: ['UPCOMING', 'IN_PROGRESS'],
  upcoming: ['UPCOMING', 'IN_PROGRESS'],
  /** Paid, but a service still waits for the expert to accept (auto-declined at the accept deadline). */
  awaiting: ['UPCOMING', 'IN_PROGRESS'],
  /** A service the expert declined, waiting to be re-assigned to another expert (or cancelled). */
  declined: ['UPCOMING', 'IN_PROGRESS'],
  pending: ['PENDING_PAYMENT'],
  completed: ['COMPLETED'],
  cancelled: ['CANCELLED'],
} as const;

/** A paid service the expert hasn't accepted yet. */
const AWAITING_ITEM = { status: 'ACTIVE', acceptedAt: null, declinedAt: null } satisfies Prisma.BookingItemWhereInput;
/** A service the expert declined (waits for the admins). */
const DECLINED_ITEM = { status: 'ACTIVE', declinedAt: { not: null } } satisfies Prisma.BookingItemWhereInput;

/** [start, end) of the appointment range in UTC (Riyadh calendar): today, the next 7 days, or this month. */
function appointmentRange(range: 'today' | 'week' | 'month') {
  const today = utcToRiyadh(new Date()).date;
  const start = riyadhToUtc(today, '00:00');
  if (range === 'today') return { gte: start, lt: addHours(start, 24) };
  if (range === 'week') return { gte: start, lt: addHours(start, 7 * 24) };
  const m = today.slice(0, 7);
  const [y, mo] = m.split('-').map(Number);
  const next = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
  return { gte: riyadhToUtc(`${m}-01`, '00:00'), lt: riyadhToUtc(`${next}-01`, '00:00') };
}

@AdminApi()
@RequirePermissions('BOOKINGS')
@Controller('admin/bookings')
export class AdminBookingsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly bookings: BookingsService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  async list(@Query({ schema: listSchema }) q: z.infer<typeof listSchema>) {
    const number = q.q && /^(HW-)?#?\d{1,7}$/i.test(q.q) ? Number(q.q.replace(/^(HW-)?#?/i, '')) : undefined;
    /** Saudi mobile in any common form ("05…", "5…", "9665…") → digits after the leading 0 / 966. */
    const phone = q.q && /^\+?\d{8,13}$/.test(q.q) ? q.q.replace(/^\+?(966|0)/, '') : undefined;
    const itemsFilter: Prisma.BookingItemWhereInput = {
      ...(q.category ? { categoryId: q.category } : {}),
      ...(q.range ? { startsAt: appointmentRange(q.range) } : {}),
      ...(q.tab === 'awaiting' ? AWAITING_ITEM : {}),
      ...(q.tab === 'declined' ? DECLINED_ITEM : {}),
    };
    const overdueIds = q.tab === 'overdue' ? await this.bookings.overdueBookingIds() : undefined;
    const where: Prisma.BookingWhereInput = {
      ...(overdueIds ? { id: { in: overdueIds } } : {}),
      status: q.tab ? { in: [...TAB_STATUS[q.tab]] } : q.status,
      cityId: q.cityId,
      ...(Object.keys(itemsFilter).length ? { items: { some: itemsFilter } } : {}),
      createdAt: {
        gte: q.from ? riyadhToUtc(q.from, '00:00') : undefined,
        lt: q.to ? new Date(riyadhToUtc(q.to, '00:00').getTime() + 86_400_000) : undefined,
      },
      ...(phone !== undefined
        ? { customer: { phone: { contains: phone } } }
        : number !== undefined
        ? { number }
        : q.q
          ? {
              OR: [
                { customer: { firstName: { contains: q.q, mode: 'insensitive' } } },
                { customer: { lastName: { contains: q.q, mode: 'insensitive' } } },
              ],
            }
          : {}),
    };
    const [rows, total, overdueCount, awaitingCount, declinedCount] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        ...paginate(q),
        select: {
          id: true,
          number: true,
          status: true,
          cityId: true,
          addressArea: true,
          totalHalalas: true,
          depositHalalas: true,
          payFull: true,
          refundHalalas: true,
          createdAt: true,
          customer: { select: { id: true, firstName: true, lastName: true, phone: true } },
          payments: { where: { status: 'PAID' }, select: { amountHalalas: true } },
          items: {
            orderBy: { startsAt: 'asc' },
            select: {
              serviceName: true,
              categoryId: true,
              durationMinutes: true,
              priceHalalas: true,
              startsAt: true,
              status: true,
              acceptedAt: true,
              declinedAt: true,
              expert: { select: { userId: true, displayName: true } },
            },
          },
        },
      }),
      this.prisma.booking.count({ where }),
      overdueIds ? Promise.resolve(overdueIds.length) : this.bookings.overdueBookingIds().then((ids) => ids.length),
      this.prisma.booking.count({ where: { status: { in: ['UPCOMING', 'IN_PROGRESS'] }, items: { some: AWAITING_ITEM } } }),
      this.prisma.booking.count({ where: { status: { in: ['UPCOMING', 'IN_PROGRESS'] }, items: { some: DECLINED_ITEM } } }),
    ]);
    return {
      overdueCount,
      awaitingCount,
      declinedCount,
      items: rows.map(({ payments, ...r }) => ({
        ...r,
        number: bookingNumber(r.number),
        paidHalalas: payments.reduce((sum, p) => sum + p.amountHalalas, 0),
      })),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
  }

  /** CSV export of the current filter (max 5,000 rows). Customer data leaves the system → audit-logged. */
  @Get('export')
  @RequirePermissions('EXPORT_DATA')
  async export(
    @Query({ schema: listSchema.omit({ page: true, pageSize: true }) }) q: Omit<z.infer<typeof listSchema>, 'page' | 'pageSize'>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    const all = await this.list({ ...q, page: 1, pageSize: 5000 } as z.infer<typeof listSchema>);
    await this.audit.log(admin, { action: 'bookings_exported', area: 'bookings', meta: { count: all.items.length, filters: q }, ip: client.ip });
    return all.items;
  }

  @Get(':id')
  async get(@Param('id', { schema: uuid }) id: string) {
    const b = await this.prisma.booking.findUnique({
      where: { id },
      include: {
        customer: { select: { id: true, firstName: true, lastName: true, phone: true } },
        items: {
          orderBy: { startsAt: 'asc' },
          include: {
            expert: { select: { userId: true, displayName: true, user: { select: { phone: true } } } },
            review: { select: { rating: true, text: true, hidden: true } },
            // اعتذارات الخبيرات عن هذه الخدمة (the open one has resolvedAt = null).
            declines: {
              orderBy: { createdAt: 'desc' },
              select: { id: true, reason: true, createdAt: true, resolution: true, resolvedAt: true, newExpertId: true, expert: { select: { userId: true, displayName: true } } },
            },
          },
        },
        payments: { select: { id: true, provider: true, amountHalalas: true, status: true, createdAt: true, paidAt: true } },
        coupon: { select: { code: true } },
      },
    });
    if (!b) throw notFound();
    const { idempotencyKey: _k, ...rest } = b;
    return { ...rest, number: bookingNumber(b.number) };
  }

  @Post(':id/cancel')
  @RequirePermissions('CANCEL_BOOKINGS')
  @HttpCode(204)
  async cancel(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: z.strictObject({ reason: text(300) }) }) body: { reason: string },
    @ClientInfo() client: ClientInfo,
  ) {
    await this.bookings.cancelByAdmin(admin, id, body.reason, client.ip);
  }

  /** تغيير موعد خدمة — any time (future slot), may go outside the expert's weekly hours, never onto a taken slot. */
  @Post(':id/items/:itemId/reschedule')
  @HttpCode(204)
  async reschedule(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuid }) id: string,
    @Param('itemId', { schema: uuid }) itemId: string,
    @Body({ schema: z.strictObject({ date: dateKey, slot: slotKey, reason: text(300) }) }) body: { date: string; slot: string; reason: string },
    @ClientInfo() client: ClientInfo,
  ) {
    await this.bookings.rescheduleByAdmin(admin, id, itemId, body.date, body.slot, body.reason, client.ip);
  }

  /** تأكيد التنفيذ نيابةً عن الخبيرة — after the service started; credits her wallet like her own confirmation. */
  @Post(':id/items/:itemId/complete')
  @HttpCode(200)
  complete(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuid }) id: string,
    @Param('itemId', { schema: uuid }) itemId: string,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.bookings.completeByAdmin(admin, id, itemId, client.ip);
  }

  /** Experts who can take this service (same category, the customer's city, free at its time) — for إسناد لخبيرة أخرى. */
  @Get(':id/items/:itemId/candidates')
  candidates(@Param('id', { schema: uuid }) id: string, @Param('itemId', { schema: uuid }) itemId: string) {
    return this.bookings.reassignCandidates(id, itemId);
  }

  /** إسناد الخدمة لخبيرة أخرى — same time and price; the deposit share follows the service (credited on completion). */
  @Post(':id/items/:itemId/reassign')
  @HttpCode(204)
  async reassign(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuid }) id: string,
    @Param('itemId', { schema: uuid }) itemId: string,
    @Body({ schema: z.strictObject({ expertId: uuid, serviceId: uuid }) }) body: { expertId: string; serviceId: string },
    @ClientInfo() client: ClientInfo,
  ) {
    await this.bookings.reassignItem(admin, id, itemId, body, client.ip);
  }

  /** إلغاء خدمة واحدة — with the refund choice, and "the expert didn't show" (adds a warning to her profile). */
  @Post(':id/items/:itemId/cancel')
  @RequirePermissions('CANCEL_BOOKINGS')
  @HttpCode(204)
  async cancelItem(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuid }) id: string,
    @Param('itemId', { schema: uuid }) itemId: string,
    @Body({
      schema: z.strictObject({ reason: text(300), refund: z.enum(['full', 'none']), expertNoShow: z.boolean().default(false) }),
    })
    body: { reason: string; refund: 'full' | 'none'; expertNoShow: boolean },
    @ClientInfo() client: ClientInfo,
  ) {
    await this.bookings.cancelItemByAdmin(admin, id, itemId, body, client.ip);
  }
}

const couponFields = z.strictObject({
  title: text(80),
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{3,20}$/),
  kind: z.enum(['PERCENT', 'FIXED']),
  value: z.number().int().min(1).max(100_000_00),
  maxDiscountHalalas: halalas().nullable().optional(),
  minTotalHalalas: halalas().nullable().optional(),
  categoryId: slug.nullable().optional(),
  cityId: slug.nullable().optional(),
  startsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  endsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  usageLimit: z.number().int().min(1).max(1_000_000).nullable().optional(),
  perCustomer: z.number().int().min(1).max(100),
  newCustomersOnly: z.boolean(),
  enabled: z.boolean(),
  /** Saved without publishing. Publishing = PATCH { draft: false }; a published coupon can't go back to draft. */
  draft: z.boolean(),
  condition: text(80).nullable().optional(),
});
// Defaults only on create — on PATCH a missing field must keep its stored value
// (zod applies .default() even inside .partial(), which used to reset perCustomer/newCustomersOnly/enabled).
const createCoupon = couponFields.extend({
  perCustomer: couponFields.shape.perCustomer.default(1),
  newCustomersOnly: z.boolean().default(false),
  enabled: z.boolean().default(true),
  draft: z.boolean().default(false),
});
const updateCoupon = couponFields.partial();
type CouponCreate = z.infer<typeof createCoupon>;
type CouponUpdate = z.infer<typeof updateCoupon>;

type CouponShape = { kind: string; value: number; startsAt: Date | null; endsAt: Date | null; usageLimit: number | null; usedCount: number };
const toDate = (v: string | null | undefined): Date | null | undefined => (v === undefined ? undefined : v ? new Date(v) : null);

/** Rules checked on the final values (body merged over the stored coupon), so a PATCH can't slip past them. */
function assertCouponValid(c: CouponShape) {
  if (c.kind === 'PERCENT' && c.value > 100) throw badRequest('invalid_value', 'النسبة لا تتجاوز 100%');
  if (c.startsAt && c.endsAt && c.startsAt >= c.endsAt) throw badRequest('invalid_dates', 'تاريخ الانتهاء يجب أن يكون بعد البداية');
  if (c.usageLimit !== null && c.usageLimit < c.usedCount) {
    throw badRequest('limit_below_used', 'حد الاستخدام أقل من عدد مرات الاستخدام الحالية');
  }
}

/** Category / city must exist — they are plain ids on the coupon (no FK). */
async function assertCouponScope(tx: Prisma.TransactionClient, b: { categoryId?: string | null; cityId?: string | null }) {
  if (b.categoryId && !(await tx.category.count({ where: { id: b.categoryId } }))) throw badRequest('invalid_category', 'القسم غير موجود');
  if (b.cityId && !(await tx.city.count({ where: { id: b.cityId } }))) throw badRequest('invalid_city', 'المدينة غير موجودة');
}

@AdminApi()
@RequirePermissions('COUPONS')
@Controller('admin/coupons')
export class AdminCouponsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  async list(@Query({ schema: pagination }) q: z.infer<typeof pagination>) {
    const [items, total] = await Promise.all([
      this.prisma.coupon.findMany({ orderBy: { createdAt: 'desc' }, ...paginate(q) }),
      this.prisma.coupon.count(),
    ]);
    return { items, total, page: q.page, pageSize: q.pageSize };
  }

  /**
   * KPI row: redemptions in the last 30 days vs. the 30 before (trend %), total discount given and the
   * share of bookings that used a coupon. Cancelled and unpaid bookings don't count.
   */
  @Get('stats')
  async stats() {
    const day = 86_400_000;
    const since = new Date(Date.now() - 30 * day);
    const before = new Date(Date.now() - 60 * day);
    const live: Prisma.BookingWhereInput = { status: { notIn: ['CANCELLED', 'PENDING_PAYMENT'] } };
    const [recent, previous, discount, withCoupon, all] = await Promise.all([
      this.prisma.couponRedemption.count({ where: { createdAt: { gte: since }, booking: live } }),
      this.prisma.couponRedemption.count({ where: { createdAt: { gte: before, lt: since }, booking: live } }),
      this.prisma.booking.aggregate({ where: { ...live, couponId: { not: null } }, _sum: { discountHalalas: true } }),
      this.prisma.booking.count({ where: { ...live, couponId: { not: null } } }),
      this.prisma.booking.count({ where: live }),
    ]);
    return {
      redemptions30d: recent,
      redemptionsTrendPct: previous ? Math.round(((recent - previous) / previous) * 100) : null,
      discountsTotalHalalas: discount._sum.discountHalalas ?? 0,
      bookingsSharePct: all ? Math.round((withCoupon / all) * 100) : 0,
    };
  }

  @Post()
  create(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: createCoupon }) body: CouponCreate, @ClientInfo() client: ClientInfo) {
    const data = { ...body, startsAt: toDate(body.startsAt) ?? null, endsAt: toDate(body.endsAt) ?? null };
    assertCouponValid({ ...data, usageLimit: data.usageLimit ?? null, usedCount: 0 });
    return this.prisma.$transaction(async (tx) => {
      await assertCouponScope(tx, body);
      const c = await tx.coupon.create({ data });
      await this.audit.log(admin, { action: 'coupon_created', area: 'offers', targetType: 'coupon', targetId: c.id, meta: { code: c.code }, ip: client.ip }, tx);
      return c;
    });
  }

  @Patch(':id')
  update(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: updateCoupon }) body: CouponUpdate,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const current = await tx.coupon.findUnique({ where: { id } });
      if (!current) throw notFound();
      if (body.draft === true && !current.draft) throw badRequest('already_published', 'لا يمكن إرجاع كوبون منشور إلى مسودة');
      const data = { ...body, startsAt: toDate(body.startsAt), endsAt: toDate(body.endsAt) };
      assertCouponValid({
        kind: data.kind ?? current.kind,
        value: data.value ?? current.value,
        startsAt: data.startsAt === undefined ? current.startsAt : data.startsAt,
        endsAt: data.endsAt === undefined ? current.endsAt : data.endsAt,
        usageLimit: data.usageLimit === undefined ? current.usageLimit : data.usageLimit,
        usedCount: current.usedCount,
      });
      await assertCouponScope(tx, body);
      const c = await tx.coupon.update({ where: { id }, data });
      await this.audit.log(admin, { action: 'coupon_updated', area: 'offers', targetType: 'coupon', targetId: id, meta: { fields: Object.keys(body) }, ip: client.ip }, tx);
      return c;
    });
  }

  /** Only a coupon nobody used can be deleted; a used one is disabled instead (bookings keep their reference). */
  @Delete(':id')
  @RequirePermissions('DELETE_DATA')
  @HttpCode(204)
  async remove(@CurrentAdmin() admin: AdminPrincipal, @Param('id', { schema: uuid }) id: string, @ClientInfo() client: ClientInfo) {
    await this.prisma.$transaction(async (tx) => {
      const c = await tx.coupon.findUnique({ where: { id }, select: { code: true, usedCount: true, _count: { select: { bookings: true } } } });
      if (!c) throw notFound();
      if (c.usedCount > 0 || c._count.bookings > 0) throw conflict('coupon_in_use', 'الكوبون مستخدم في حجوزات — يمكنكِ إيقافه بدل حذفه');
      await tx.coupon.delete({ where: { id } });
      await this.audit.log(admin, { action: 'coupon_deleted', area: 'offers', targetType: 'coupon', targetId: id, meta: { code: c.code }, ip: client.ip }, tx);
    });
  }
}
