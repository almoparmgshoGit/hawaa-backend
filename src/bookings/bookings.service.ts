import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';

import type { AdminPrincipal } from '../common/auth-context.js';
import { AuditService } from '../common/audit.service.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { addHours, addMinutes, coveredHours, riyadhToUtc, TRAVEL_BUFFER_HOURS, travelHours } from '../common/time.js';
import { Prisma } from '../generated/prisma/client.js';
import type { BookingStatus } from '../generated/prisma/enums.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { LoyaltyService } from '../loyalty/loyalty.service.js';
import { AdminAlertsService, bookingNo } from '../notifications/admin-alerts.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import type { CreateBookingInput } from './bookings.schemas.js';
import { PricingService } from './pricing.service.js';
import { RefundsService } from '../refunds/refunds.service.js';
import { PAYMENT_GRACE_MINUTES, SlotHoldsService } from './slot-holds.service.js';
import { lateSince } from './late.js';
import { collectFines } from '../experts/penalties.js';
import { currentExemption, serviceNet } from '../experts/exemptions.js';

/** Old unpaid bookings without payBy hold their slots for this long, then are released. */
const PAYMENT_WINDOW_MIN = 15;

/** A customer may move a service herself until this many hours before it (user rule, 2026-11-19). Admins: any time. */
export const RESCHEDULE_MIN_HOURS = 24;
/** How early before the appointment the expert can mark herself "on the way". */
export const ON_THE_WAY_WINDOW_HOURS = 3;
/** After a service ends, her next service counts as "next" (gets an arrival time) if it starts within this many hours after the travel time. */
const NEXT_ARRIVAL_WINDOW_HOURS = 3;
const maxDate = (a: Date, b: Date) => (a > b ? a : b);

/** cancelReason of a service the expert never accepted in time (declined automatically, full refund). */
export const EXPERT_NO_RESPONSE = 'expert_no_response';
/** cancelReason of a declined service nobody re-assigned before it started (cancelled by the system, full refund). */
export const EXPERT_DECLINED = 'expert_declined';
/** The accept window always closes at least this long before the appointment. */
const ACCEPT_CLOSE_BEFORE_START_HOURS = 1;

/** Until when the expert can accept a paid service: paidAt + window, but no later than 1h before it starts. */
export function acceptDeadline(paidAt: Date, startsAt: Date, windowMinutes: number) {
  const byWindow = addMinutes(paidAt, windowMinutes);
  const byStart = addHours(startsAt, -ACCEPT_CLOSE_BEFORE_START_HOURS);
  return byWindow < byStart ? byWindow : byStart;
}

/**
 * Accept deadline of one service. Re-assigned by an admin → the window starts at the re-assignment and runs until
 * the appointment itself (an admin may re-assign shortly before it, after agreeing it with her).
 */
export function itemAcceptDeadline(paidAt: Date, assignedAt: Date | null, startsAt: Date, windowMinutes: number) {
  if (!assignedAt || assignedAt <= paidAt) return acceptDeadline(paidAt, startsAt, windowMinutes);
  const byWindow = addMinutes(assignedAt, windowMinutes);
  return byWindow < startsAt ? byWindow : startsAt;
}

/** A service is "overdue" when it ended this long ago and the expert still hasn't confirmed it (or declined). */
export const OVERDUE_GRACE_MINUTES = 120;

const isUniqueViolation = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

export const bookingNumber = (n: number) => `HW-${n}`;

/**
 * What the EXPERT sees about the money of one of her services (never shown to the customer): how it was paid, the
 * platform commission (0 while exempt), and what reaches her balance (negative = commission debt).
 */
function commissionView(
  b: { payFull: boolean; depositBaseHalalas: number; subtotalHalalas: number; commissionPct: number },
  i: { priceHalalas: number; commissionPct: number | null; exemptionId: string | null; earningHalalas: number | null },
) {
  const n = serviceNet(b, i);
  return {
    payFull: b.payFull,
    commissionPct: n.commissionPct,
    commissionHalalas: n.commission,
    exempt: !!i.exemptionId,
    /** Expected until it is completed; then what was actually credited. */
    netHalalas: i.earningHalalas ?? n.net,
  };
}

/** Fields a customer sees about her booking — no internal ids of other users, no commission. */
const customerBookingSelect = {
  id: true,
  number: true,
  status: true,
  cityId: true,
  addressArea: true,
  addressStreet: true,
  latitude: true,
  longitude: true,
  subtotalHalalas: true,
  discountHalalas: true,
  pointsRedeemed: true,
  pointsHalalas: true,
  totalHalalas: true,
  depositHalalas: true,
  payFull: true,
  refundHalalas: true,
  createdAt: true,
  cancelledAt: true,
  /** Unpaid → released at this time (her 10-minute slot holds). */
  payBy: true,
  items: {
    orderBy: { startsAt: 'asc' },
    select: {
      id: true,
      expertId: true,
      // Needed by the app to load the expert's free slots when she changes the time.
      serviceId: true,
      serviceName: true,
      optionLabel: true,
      categoryId: true,
      durationMinutes: true,
      priceHalalas: true,
      companions: true,
      startsAt: true,
      previousStartsAt: true,
      rescheduledAt: true,
      rescheduledBy: true,
      status: true,
      cancelledAt: true,
      cancelledBy: true,
      cancelReason: true,
      acceptedAt: true,
      departedAt: true,
      etaAt: true,
      refundHalalas: true,
      // Phone is removed in present() unless contact is allowed (paid booking, she accepted, not finished).
      expert: { select: { displayName: true, avatarFileId: true, user: { select: { phone: true } } } },
      review: { select: { rating: true } },
    },
  },
  payments: { where: { status: 'PAID' }, select: { amountHalalas: true, paidAt: true, provider: true } },
  // Where each refund stands (المراجعة / قيد التنفيذ / تم — للمحفظة أو لوسيلة الدفع).
  refunds: { select: { itemId: true, status: true, destination: true, requestedHalalas: true, amountHalalas: true, decisionNote: true } },
} satisfies Prisma.BookingSelect;

/** A review at or below this rating alerts the dashboard (customer care follows up). */
const LOW_RATING = 2;

@Injectable()
export class BookingsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Bookings');
  private sweeper?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly loyalty: LoyaltyService,
    private readonly notifications: NotificationsService,
    private readonly refunds: RefundsService,
    private readonly adminAlerts: AdminAlertsService,
    private readonly holds: SlotHoldsService,
  ) {}

  onModuleInit() {
    this.sweeper = setInterval(() => {
      this.expireUnpaid().catch((e: Error) => this.logger.error(`expireUnpaid failed: ${e.message}`));
      this.expireUnaccepted().catch((e: Error) => this.logger.error(`expireUnaccepted failed: ${e.message}`));
      this.expireDeclined().catch((e: Error) => this.logger.error(`expireDeclined failed: ${e.message}`));
      this.autoComplete().catch((e: Error) => this.logger.error(`autoComplete failed: ${e.message}`));
    }, 60_000);
    this.sweeper.unref();
  }

  onModuleDestroy() {
    clearInterval(this.sweeper);
  }

  // ───────────── Customer ─────────────

  quote(customerId: string, input: Parameters<PricingService['quote']>[1]) {
    return this.pricing.quote(customerId, input).then((q) => ({
      items: q.items.map(({ hours: _hours, travel: _travel, lockHours: _lock, ...i }) => i),
      subtotalHalalas: q.subtotalHalalas,
      discountHalalas: q.discountHalalas,
      totalHalalas: q.totalHalalas,
      depositHalalas: q.depositHalalas,
      depositBaseHalalas: q.depositBaseHalalas,
      payFull: q.payFull,
      points: q.points,
    }));
  }

  /**
   * Creates a booking in PENDING_PAYMENT. Race-safe:
   *  - every service needs her live 10-minute slot hold (SlotHoldsService); under the per-expert lock the holds become
   *    SlotLock rows (PK expertId+hour → a concurrent booking of the same hour fails anyway);
   *  - unpaid, the booking is released when the earliest hold would have ended (payBy);
   *  - coupon usage is incremented with a conditional update → limits can't be exceeded in parallel;
   *  - the Idempotency-Key makes client retries return the same booking instead of a duplicate.
   */
  async create(customerId: string, input: CreateBookingInput, idempotencyKey: string) {
    const existing = await this.prisma.booking.findUnique({
      where: { customerId_idempotencyKey: { customerId, idempotencyKey } },
      select: customerBookingSelect,
    });
    if (existing) return this.present(existing);

    // Service area = the enabled cities (and their region). Any district inside the city is accepted.
    const served = await this.prisma.city.count({ where: { id: input.cityId, enabled: true, region: { enabled: true } } });
    if (!served) throw badRequest('out_of_area', 'الخدمة غير متاحة في هذه المدينة حالياً');

    try {
      const id = await this.prisma.$transaction(
        async (tx) => {
          if (input.couponCode) {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`coupon:${input.couponCode}:${customerId}`}))`;
          }
          await this.pricing.lockExperts(tx, input.items.map((i) => i.expertId));
          const heldUntil = await this.holds.assertHeld(tx, customerId, input.items);
          const q = await this.pricing.quote(customerId, input, tx);
          // A friend's expert link: recorded only when that expert is in this booking (rewards come on delivery).
          const referralId =
            input.referral && q.items.some((i) => i.expertId === input.referral!.expertId)
              ? await this.loyalty.recordExpertReferral(tx, customerId, input.referral.code, input.referral.expertId)
              : null;

          const booking = await tx.booking.create({
            data: {
              customerId,
              idempotencyKey,
              cityId: input.cityId,
              addressArea: input.address.area,
              addressStreet: input.address.street,
              latitude: input.address.latitude,
              longitude: input.address.longitude,
              subtotalHalalas: q.subtotalHalalas,
              discountHalalas: q.discountHalalas,
              pointsRedeemed: q.points.redeemed,
              pointsHalalas: q.points.halalas,
              totalHalalas: q.totalHalalas,
              depositHalalas: q.depositHalalas,
              depositBaseHalalas: q.depositBaseHalalas,
              payFull: q.payFull,
              commissionPct: q.commissionPct,
              couponId: q.coupon?.id,
              referralId,
              payBy: maxDate(heldUntil ?? new Date(), addMinutes(new Date(), PAYMENT_GRACE_MINUTES)),
            },
          });

          for (const it of q.items) {
            // إعفاء من العمولة: decided now, per service (the items created above already count toward an
            // "N orders" exemption). With a 0% platform rate there's nothing to exempt — none is used up.
            const exemption = q.commissionPct > 0 ? await currentExemption(tx, it.expertId) : null;
            const item = await tx.bookingItem.create({
              data: {
                bookingId: booking.id,
                expertId: it.expertId,
                serviceId: it.serviceId,
                optionId: it.optionId,
                serviceName: it.serviceName,
                optionLabel: it.optionLabel,
                categoryId: it.categoryId,
                durationMinutes: it.durationMinutes,
                priceHalalas: it.priceHalalas,
                companions: it.companions,
                startsAt: it.startsAt,
                commissionPct: exemption ? 0 : q.commissionPct,
                exemptionId: exemption?.id ?? null,
                // Bookings are confirmed on booking (owner's rule) — no accept step; the expert only marks «في الطريق».
                acceptedAt: new Date(),
              },
            });
            await tx.slotLock.createMany({ data: it.lockHours.map((h) => ({ expertId: it.expertId, startsAt: h, itemId: item.id })) });
          }

          await this.holds.consume(tx, customerId, input.items.map((i) => i.holdId));

          if (q.coupon) {
            const claimed = await tx.coupon.updateMany({
              where: {
                id: q.coupon.id,
                enabled: true,
                ...(q.coupon.usageLimit !== null ? { usedCount: { lt: q.coupon.usageLimit } } : {}),
              },
              data: { usedCount: { increment: 1 } },
            });
            if (claimed.count !== 1) throw badRequest('coupon_exhausted', 'انتهى عدد مرات استخدام الكود');
            await tx.couponRedemption.create({ data: { couponId: q.coupon.id, customerId, bookingId: booking.id } });
          }

          // Points are taken now (balance re-checked under the customer's row lock) and given back if the booking
          // is cancelled before anything is delivered — including unpaid bookings released by the sweeper.
          if (q.points.redeemed > 0) {
            await this.loyalty.spend(tx, {
              userId: customerId,
              kind: 'REDEEM',
              points: q.points.redeemed,
              refId: booking.id,
              bookingId: booking.id,
              note: `استبدال في الحجز ${bookingNumber(booking.number)}`,
            });
          }

          // Nothing to pay (100% coupon or 0% deposit) → confirmed immediately.
          if (q.depositHalalas === 0) await tx.booking.update({ where: { id: booking.id }, data: { status: 'UPCOMING' } });
          return booking.id;
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000 },
      );
      return this.getForCustomer(customerId, id);
    } catch (e) {
      if (isUniqueViolation(e)) {
        // Either the same Idempotency-Key raced us, or a slot was taken in parallel.
        const raced = await this.prisma.booking.findUnique({
          where: { customerId_idempotencyKey: { customerId, idempotencyKey } },
          select: customerBookingSelect,
        });
        if (raced) return this.present(raced);
        throw conflict('slot_taken', 'تم حجز هذا الموعد للتو، اختاري وقتاً آخر');
      }
      throw e;
    }
  }

  async listForCustomer(customerId: string, status: 'upcoming' | 'past' | 'cancelled', page: number, pageSize: number) {
    const statuses: Record<typeof status, BookingStatus[]> = {
      upcoming: ['PENDING_PAYMENT', 'UPCOMING', 'IN_PROGRESS'],
      past: ['COMPLETED'],
      cancelled: ['CANCELLED'],
    };
    const where = { customerId, status: { in: statuses[status] } };
    const [rows, total] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        select: customerBookingSelect,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.booking.count({ where }),
    ]);
    return { items: rows.map((r) => this.present(r)), total, page, pageSize };
  }

  async getForCustomer(customerId: string, bookingId: string) {
    // Ownership is part of the query: someone else's booking id behaves exactly like a missing one (IDOR / BOLA).
    const row = await this.prisma.booking.findFirst({ where: { id: bookingId, customerId }, select: customerBookingSelect });
    if (!row) throw notFound();
    // Cancellation terms computed here (platform settings), so the app never hard-codes the policy.
    const settings = await this.settings.get();
    const firstStart = row.items
      .filter((i) => i.status === 'ACTIVE')
      .reduce<Date | null>((min, i) => (!min || i.startsAt < min ? i.startsAt : min), null);
    return {
      ...this.present(row),
      cancellation: {
        freeUntil: firstStart ? addHours(firstStart, -settings.freeCancelHours).toISOString() : null,
        freeCancelHours: settings.freeCancelHours,
        lateCancel: settings.lateCancel,
      },
      reschedule: { minHoursBefore: RESCHEDULE_MIN_HOURS },
    };
  }

  /**
   * Customer view of a booking. The expert's phone is shared only while it's useful and legitimate: the booking is
   * paid (UPCOMING / IN_PROGRESS), she accepted that service, and it isn't finished or cancelled. Otherwise it's dropped.
   * The arrival time is only meaningful on an active service.
   */
  private present(row: Prisma.BookingGetPayload<{ select: typeof customerBookingSelect }>) {
    const paidHalalas = row.payments.reduce((s, p) => s + p.amountHalalas, 0);
    const live = row.status === 'UPCOMING' || row.status === 'IN_PROGRESS';
    const now = new Date();
    const items = row.items.map(({ expert: { user, ...expert }, etaAt, ...i }) => {
      const active = live && i.status === 'ACTIVE';
      // تأخر الخبيرة: while set, the app offers wait / contact / change the time / complaint.
      const late = lateSince({ ...i, etaAt, bookingStatus: row.status }, now);
      return {
        ...i,
        etaAt: active ? etaAt : null,
        lateSince: late?.toISOString() ?? null,
        expert: { ...expert, phone: active && i.acceptedAt ? user.phone : null },
      };
    });
    return { ...row, items, number: bookingNumber(row.number), paidHalalas };
  }

  /** Share of the booking's deposit that belongs to one service (proportional to its price). */
  private depositShare(b: { depositHalalas: number; subtotalHalalas: number }, priceHalalas: number) {
    return b.subtotalHalalas > 0 ? Math.floor((b.depositHalalas * priceHalalas) / b.subtotalHalalas) : 0;
  }

  /** Customer's refund for one service under the platform's cancellation policy. */
  private customerRefund(share: number, startsAt: Date, settings: { freeCancelHours: number; lateCancel: string }) {
    if (startsAt >= addHours(new Date(), settings.freeCancelHours)) return share;
    return settings.lateCancel === 'half-refund' ? Math.floor(share / 2) : 0;
  }

  private async loadForCancel(where: Prisma.BookingWhereInput) {
    const booking = await this.prisma.booking.findFirst({
      where,
      include: {
        items: { select: { id: true, expertId: true, startsAt: true, priceHalalas: true, status: true, departedAt: true } },
        payments: { where: { status: 'PAID' }, select: { amountHalalas: true } },
      },
    });
    if (!booking) throw notFound();
    return { booking, paid: booking.payments.reduce((s, p) => s + p.amountHalalas, 0) };
  }

  /** Whole booking (every service still active). Refunds follow the policy per service. */
  async cancelByCustomer(customerId: string, bookingId: string, reason?: string) {
    const { booking, paid } = await this.loadForCancel({ id: bookingId, customerId });
    if (!['PENDING_PAYMENT', 'UPCOMING'].includes(booking.status)) throw badRequest('not_cancellable', 'لا يمكن إلغاء هذا الحجز');
    const active = booking.items.filter((i) => i.status === 'ACTIVE');
    if (!active.length) throw badRequest('not_cancellable', 'لا يمكن إلغاء هذا الحجز');
    if (active.some((i) => i.startsAt <= new Date())) throw badRequest('already_started', 'لا يمكن إلغاء حجز بدأ موعده');

    const settings = await this.settings.get();
    await this.cancelItems(booking.id, {
      itemIds: active.map((i) => i.id),
      allowedStatuses: ['PENDING_PAYMENT', 'UPCOMING'],
      by: 'customer',
      reason,
      customerId,
      refundFor: (item) => (paid > 0 ? this.customerRefund(this.depositShare(booking, item.priceHalalas), item.startsAt, settings) : 0),
    });
    return this.getForCustomer(customerId, bookingId);
  }

  /**
   * One service of a (multi-expert) booking. Only once the deposit is paid — before that the customer edits her cart
   * or cancels the whole booking, so the pending payment amount never goes stale.
   */
  async cancelItemByCustomer(customerId: string, bookingId: string, itemId: string, reason?: string) {
    const { booking, paid } = await this.loadForCancel({ id: bookingId, customerId });
    const item = booking.items.find((i) => i.id === itemId);
    if (!item) throw notFound();
    if (booking.status === 'PENDING_PAYMENT') {
      throw badRequest('pay_or_cancel_all', 'لم يتم دفع العربون بعد — ألغي الحجز كاملاً ثم احجزي من جديد');
    }
    if (!['UPCOMING', 'IN_PROGRESS'].includes(booking.status) || item.status !== 'ACTIVE') {
      throw badRequest('not_cancellable', 'لا يمكن إلغاء هذه الخدمة');
    }
    if (item.startsAt <= new Date()) throw badRequest('already_started', 'لا يمكن إلغاء خدمة بدأ موعدها');

    const settings = await this.settings.get();
    await this.cancelItems(booking.id, {
      itemIds: [item.id],
      allowedStatuses: ['UPCOMING', 'IN_PROGRESS'],
      by: 'customer',
      reason,
      customerId,
      refundFor: (i) => (paid > 0 ? this.customerRefund(this.depositShare(booking, i.priceHalalas), i.startsAt, settings) : 0),
    });
    return this.getForCustomer(customerId, bookingId);
  }

  /**
   * The expert can't make it. Nothing is cancelled and the customer isn't told: the service leaves her calendar
   * (hours released, no longer in her upcoming list) and goes to the admins, who re-assign it to another expert
   * (reassignItem) or cancel it. Not handled by its start time → the system cancels it with a full refund.
   */
  /** إنذار تلقائي: her declines + bookings she let expire (30 days) reached settings.expertWarnAfter. */
  private async warnIfTooManyDeclines(expertId: string) {
    const { expertWarnAfter } = await this.settings.get();
    const since = addHours(new Date(), -30 * 24);
    const [declines, unanswered] = await Promise.all([
      this.prisma.expertDecline.count({ where: { expertId, createdAt: { gte: since } } }),
      this.prisma.bookingItem.count({ where: { expertId, cancelReason: EXPERT_NO_RESPONSE, cancelledAt: { gte: since } } }),
    ]);
    const total = declines + unanswered;
    if (total < expertWarnAfter) return;
    this.notifications.expertWarned(
      expertId,
      `اعتذرتِ عن ${total} حجوزات أو لم تقبليها خلال آخر 30 يوماً — تكرار ذلك قد يعرّض حسابك لإيقاف استقبال الطلبات`,
    );
  }

  async declineByExpert(expertId: string, itemId: string, reason: string) {
    const item = await this.prisma.bookingItem.findFirst({
      where: { id: itemId, expertId },
      select: { id: true, bookingId: true, status: true, startsAt: true, departedAt: true, declinedAt: true, booking: { select: { status: true } } },
    });
    if (!item) throw notFound();
    if (!['UPCOMING', 'IN_PROGRESS'].includes(item.booking.status) || item.status !== 'ACTIVE' || item.declinedAt) {
      throw badRequest('not_declinable', 'لا يمكن الاعتذار عن هذا الحجز');
    }
    if (item.startsAt <= new Date()) throw badRequest('already_started', 'لا يمكن الاعتذار بعد بدء الموعد');
    if (item.departedAt) throw badRequest('already_departed', 'سجّلتِ التوجه للعميلة — تواصلي مع الدعم إذا طرأ ظرف');

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Booking" WHERE id = ${item.bookingId}::uuid FOR UPDATE`;
      const now = new Date();
      const done = await tx.bookingItem.updateMany({
        where: { id: itemId, expertId, status: 'ACTIVE', declinedAt: null, departedAt: null },
        data: { declinedAt: now, acceptedAt: null, etaAt: null },
      });
      if (done.count !== 1) throw conflict('booking_changed', 'تغيرت حالة الحجز، حدّثي الصفحة');
      await tx.slotLock.deleteMany({ where: { itemId } });
      await tx.expertDecline.create({ data: { itemId, bookingId: item.bookingId, expertId, reason } });
    });
    this.notifications.itemDeclined(itemId, reason);
    await this.warnIfTooManyDeclines(expertId);
    return { ok: true };
  }

  /**
   * Experts who can take a declined service: same category, serving the booking's city, active and not paused, and
   * free at that time (her weekly hours, no booking / hold on the service or travel hours). Each with her matching services.
   */
  async reassignCandidates(bookingId: string, itemId: string) {
    const item = await this.prisma.bookingItem.findFirst({
      where: { id: itemId, bookingId },
      select: {
        expertId: true,
        categoryId: true,
        startsAt: true,
        companions: true,
        status: true,
        declinedAt: true,
        booking: { select: { cityId: true, customerId: true } },
        declines: { select: { expertId: true } },
      },
    });
    if (!item) throw notFound();
    const declinedBy = new Set([item.expertId, ...item.declines.map((d) => d.expertId)]);
    const now = new Date();
    const experts = await this.prisma.expertProfile.findMany({
      where: {
        userId: { notIn: [...declinedBy] },
        status: 'ACTIVE',
        user: { status: 'ACTIVE', role: 'EXPERT' },
        serviceCityIds: { has: item.booking.cityId },
        OR: [{ bookingsPausedUntil: null }, { bookingsPausedUntil: { lte: now } }],
        services: { some: { categoryId: item.categoryId, active: true, deletedAt: null, blockedAt: null } },
      },
      select: {
        userId: true,
        displayName: true,
        avatarFileId: true,
        ratingSum: true,
        ratingCount: true,
        completedCount: true,
        services: {
          where: { categoryId: item.categoryId, active: true, deletedAt: null, blockedAt: null },
          select: { id: true, name: true, durationMinutes: true, priceHalalas: true, discountHalalas: true },
        },
      },
      orderBy: [{ completedCount: 'desc' }, { userId: 'asc' }],
      take: 100,
    });
    const persons = 1 + item.companions;
    const rows = [];
    for (const e of experts) {
      const services = [];
      for (const s of e.services) {
        const minutes = s.durationMinutes * persons;
        const free = await this.pricing
          .assertSlotsOpen(e.userId, coveredHours(item.startsAt, minutes), travelHours(item.startsAt, minutes), this.prisma, { customerId: item.booking.customerId })
          .then(() => null)
          .catch((err: { message?: string }) => err.message ?? 'غير متاحة');
        services.push({ id: s.id, name: s.name, durationMinutes: minutes, priceHalalas: (s.discountHalalas ?? s.priceHalalas) * persons, unavailable: free });
      }
      rows.push({
        expertId: e.userId,
        displayName: e.displayName,
        avatarFileId: e.avatarFileId,
        rating: e.ratingCount ? Math.round((e.ratingSum / e.ratingCount) * 10) / 10 : null,
        completedCount: e.completedCount,
        services,
        available: services.some((s) => !s.unavailable),
      });
    }
    // Free ones first.
    return rows.sort((a, b) => Number(b.available) - Number(a.available));
  }

  /**
   * إسناد الخدمة لخبيرة أخرى. Same time, same price the customer agreed to (and paid the deposit on); her service
   * replaces the old one. Her hours are claimed like a new booking (weekly hours, free service + travel hours).
   * The deposit goes with the service: an expert is credited her share only when she completes it, so the declining
   * expert never had it and the new one gets it on completion. She must accept it (her window starts now).
   */
  async reassignItem(admin: AdminPrincipal, bookingId: string, itemId: string, body: { expertId: string; serviceId: string }, ip: string | null) {
    const now = new Date();
    let fromExpertId = '';
    let wasDeclined = false;
    try {
      await this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "Booking" WHERE id = ${bookingId}::uuid FOR UPDATE`;
          const item = await tx.bookingItem.findFirst({
            where: { id: itemId, bookingId },
            select: {
              id: true,
              expertId: true,
              categoryId: true,
              companions: true,
              startsAt: true,
              status: true,
              departedAt: true,
              declinedAt: true,
              booking: { select: { status: true, cityId: true, customerId: true } },
            },
          });
          if (!item) throw notFound();
          if (item.status !== 'ACTIVE' || !['UPCOMING', 'IN_PROGRESS'].includes(item.booking.status) || item.departedAt) {
            throw badRequest('not_reassignable', 'لا يمكن إسناد هذه الخدمة');
          }
          if (item.startsAt <= now) throw badRequest('already_started', 'بدأ موعد هذه الخدمة');
          if (body.expertId === item.expertId) throw badRequest('same_expert', 'الخدمة مسندة لهذه الخبيرة حالياً');
          fromExpertId = item.expertId;
          wasDeclined = !!item.declinedAt;

          const service = await tx.expertService.findFirst({
            where: {
              id: body.serviceId,
              expertId: body.expertId,
              categoryId: item.categoryId,
              active: true,
              deletedAt: null,
              blockedAt: null,
              expert: {
                status: 'ACTIVE',
                serviceCityIds: { has: item.booking.cityId },
                user: { status: 'ACTIVE', role: 'EXPERT' },
                OR: [{ bookingsPausedUntil: null }, { bookingsPausedUntil: { lte: now } }],
              },
            },
            select: { id: true, name: true, durationMinutes: true },
          });
          if (!service) throw badRequest('expert_not_eligible', 'الخبيرة لا تقدم خدمة من نفس القسم في مدينة العميلة أو غير متاحة حالياً');

          const minutes = service.durationMinutes * (1 + item.companions);
          const hours = coveredHours(item.startsAt, minutes);
          const travel = travelHours(item.startsAt, minutes);
          await this.pricing.lockExperts(tx, [item.expertId, body.expertId]);
          await tx.slotLock.deleteMany({ where: { itemId } });
          await this.pricing.assertSlotsOpen(body.expertId, hours, travel, tx, { customerId: item.booking.customerId });
          await tx.slotLock.createMany({ data: [...hours, ...travel].map((h) => ({ expertId: body.expertId, startsAt: h, itemId })) });

          const done = await tx.bookingItem.updateMany({
            where: { id: itemId, expertId: item.expertId, status: 'ACTIVE', departedAt: null },
            data: {
              expertId: body.expertId,
              serviceId: service.id,
              serviceName: service.name,
              optionId: null,
              durationMinutes: minutes,
              // Confirmed for the new expert right away (no accept step).
              acceptedAt: now,
              etaAt: null,
              declinedAt: null,
              assignedAt: now,
            },
          });
          if (done.count !== 1) throw conflict('booking_changed', 'تغيرت حالة الحجز، حدّثي الصفحة');
          await tx.expertDecline.updateMany({
            where: { itemId, resolvedAt: null },
            data: { resolution: 'reassigned', resolvedAt: now, resolvedById: admin.id, newExpertId: body.expertId },
          });
          await this.audit.log(
            admin,
            { action: 'booking_item_reassigned', area: 'bookings', targetType: 'booking', targetId: bookingId, meta: { itemId, from: item.expertId, to: body.expertId, serviceId: service.id }, ip },
            tx,
          );
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000 },
      );
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('slot_taken', 'هذا الموعد لم يعد متاحاً لدى الخبيرة، اختاري خبيرة أخرى');
      throw e;
    }
    // The expert who declined isn't told again; one who had it taken away by an admin is.
    this.notifications.itemReassigned(itemId, wasDeclined ? null : fromExpertId);
  }

  async cancelByAdmin(admin: AdminPrincipal, bookingId: string, reason: string, ip: string | null) {
    const { booking, paid } = await this.loadForCancel({ id: bookingId });
    if (!['PENDING_PAYMENT', 'UPCOMING', 'IN_PROGRESS'].includes(booking.status)) throw badRequest('not_cancellable', 'لا يمكن إلغاء هذا الحجز');
    const active = booking.items.filter((i) => i.status === 'ACTIVE');
    if (!active.length) throw badRequest('not_cancellable', 'لا يمكن إلغاء هذا الحجز');
    await this.cancelItems(booking.id, {
      itemIds: active.map((i) => i.id),
      allowedStatuses: ['PENDING_PAYMENT', 'UPCOMING', 'IN_PROGRESS'],
      by: 'admin',
      reason,
      customerId: booking.customerId,
      // Platform-initiated → full share of what was paid, regardless of timing.
      refundFor: (i) => (paid > 0 ? this.depositShare(booking, i.priceHalalas) : 0),
      audit: { admin, ip },
    });
  }

  /**
   * Cancels some services of a booking in one transaction:
   *  - the booking row is locked (FOR UPDATE) so a parallel cancel / completion of the same booking waits (no lost update);
   *  - each service flips ACTIVE → CANCELLED with compare-and-set, its hours are released;
   *  - refunds go to the wallet, one ledger row per service (unique (kind, refId) → never refunded twice);
   *  - when no active service remains, the booking becomes COMPLETED (if something was delivered) or CANCELLED.
   */
  private async cancelItems(
    bookingId: string,
    opts: {
      itemIds: string[];
      allowedStatuses: BookingStatus[];
      by: 'customer' | 'expert' | 'admin' | 'system';
      reason?: string;
      customerId: string;
      refundFor: (item: { id: string; priceHalalas: number; startsAt: Date }) => number;
      audit?: { admin: AdminPrincipal; ip: string | null };
      /** Only services the expert hasn't accepted — an accept that lands first wins and this cancel aborts. */
      unacceptedOnly?: boolean;
    },
  ) {
    const unaccepted = opts.unacceptedOnly ? { acceptedAt: null } : {};
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Booking" WHERE id = ${bookingId}::uuid FOR UPDATE`;
      const booking = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { status: true } });
      if (!opts.allowedStatuses.includes(booking.status)) throw conflict('booking_changed', 'تغيرت حالة الحجز، حدّثي الصفحة');

      const items = await tx.bookingItem.findMany({
        where: { bookingId, id: { in: opts.itemIds }, status: 'ACTIVE', ...unaccepted },
        select: { id: true, priceHalalas: true, startsAt: true },
      });
      if (!items.length || items.length !== opts.itemIds.length) throw conflict('booking_changed', 'تغيرت حالة الحجز، حدّثي الصفحة');

      const now = new Date();
      let refundTotal = 0;
      for (const item of items) {
        const refund = Math.max(0, opts.refundFor(item));
        const done = await tx.bookingItem.updateMany({
          where: { id: item.id, status: 'ACTIVE', ...unaccepted },
          data: { status: 'CANCELLED', cancelledAt: now, cancelledBy: opts.by, cancelReason: opts.reason, refundHalalas: refund },
        });
        if (done.count !== 1) throw conflict('booking_changed', 'تغيرت حالة الحجز، حدّثي الصفحة');
        refundTotal += refund;
      }
      await tx.slotLock.deleteMany({ where: { itemId: { in: items.map((i) => i.id) } } });
      // An expert's decline waiting for the admins is closed by the cancellation.
      await tx.expertDecline.updateMany({
        where: { itemId: { in: items.map((i) => i.id) }, resolvedAt: null },
        data: { resolution: opts.reason === EXPERT_DECLINED ? 'expired' : 'cancelled', resolvedAt: now, resolvedById: opts.audit?.admin.id },
      });
      // Cancelled because of the expert (declined and not re-assigned / never accepted) → optional wallet credit on
      // top of the full refund (settings.expertCancel). One per service: unique (kind, refId).
      if (opts.reason === EXPERT_DECLINED || opts.reason === EXPERT_NO_RESPONSE) {
        const s = await this.settings.get();
        if (s.expertCancel === 'full-refund-credit' && s.expertCancelCreditHalalas > 0) {
          for (const item of items) {
            const given = await tx.walletTxn.findUnique({ where: { kind_refId: { kind: 'COMPENSATION', refId: item.id } }, select: { id: true } });
            if (given) continue;
            await tx.walletTxn.create({
              data: { userId: opts.customerId, kind: 'COMPENSATION', amountHalalas: s.expertCancelCreditHalalas, refId: item.id, note: 'تعويض — إلغاء بسبب الخبيرة' },
            });
            await tx.user.update({ where: { id: opts.customerId }, data: { walletBalance: { increment: s.expertCancelCreditHalalas } } });
          }
        }
      }
      // Refund per service through the refund policy (automatic → wallet/card now, or waits for staff approval).
      for (const item of items) {
        const amount = Math.max(0, opts.refundFor(item));
        await this.refunds.request(tx, {
          refKey: `item:${item.id}`,
          bookingId,
          itemId: item.id,
          customerId: opts.customerId,
          amountHalalas: amount,
          cancelledBy: opts.by,
          reason: opts.reason,
        });
      }

      const [activeLeft, completed] = await Promise.all([
        tx.bookingItem.count({ where: { bookingId, status: 'ACTIVE' } }),
        tx.bookingItem.count({ where: { bookingId, status: 'COMPLETED' } }),
      ]);
      const data: Prisma.BookingUpdateInput = { refundHalalas: { increment: refundTotal } };
      if (activeLeft === 0 && completed > 0) data.status = 'COMPLETED';
      if (activeLeft === 0 && completed === 0) {
        Object.assign(data, { status: 'CANCELLED', cancelledAt: now, cancelledBy: opts.by, cancelReason: opts.reason });
        // Nothing was delivered → the coupon use is given back.
        const redemption = await tx.couponRedemption.findUnique({ where: { bookingId } });
        if (redemption) {
          await tx.couponRedemption.delete({ where: { id: redemption.id } });
          await tx.coupon.updateMany({ where: { id: redemption.couponId, usedCount: { gt: 0 } }, data: { usedCount: { decrement: 1 } } });
        }
        // …and so are the loyalty points spent on it.
        await this.loyalty.refundRedemption(tx, bookingId);
      }
      await tx.booking.update({ where: { id: bookingId }, data });

      if (opts.audit) {
        await this.audit.log(
          opts.audit.admin,
          {
            action: 'booking_cancelled',
            area: 'bookings',
            targetType: 'booking',
            targetId: bookingId,
            meta: { reason: opts.reason ?? null, refundHalalas: refundTotal, items: items.length },
            ip: opts.audit.ip,
          },
          tx,
        );
      }
    });
    this.notifications.itemsCancelled(opts.itemIds, opts.by);
  }

  /** Releases slots held by bookings that were never paid. Safe on several instances (row lock + status check). */
  async expireUnpaid() {
    const now = new Date();
    const cutoff = new Date(now.getTime() - PAYMENT_WINDOW_MIN * 60_000);
    const stale = await this.prisma.booking.findMany({
      where: { status: 'PENDING_PAYMENT', OR: [{ payBy: { lt: now } }, { payBy: null, createdAt: { lt: cutoff } }] },
      select: { id: true, customerId: true, items: { where: { status: 'ACTIVE' }, select: { id: true } } },
      take: 100,
    });
    for (const b of stale) {
      if (!b.items.length) continue;
      await this.cancelItems(b.id, {
        itemIds: b.items.map((i) => i.id),
        allowedStatuses: ['PENDING_PAYMENT'],
        by: 'system',
        reason: 'payment_timeout',
        customerId: b.customerId,
        refundFor: () => 0,
      }).catch(() => undefined);
    }
  }

  /**
   * Paid services the expert didn't accept before acceptDeadline() are declined by the system:
   * full refund of their deposit share, slot released, both sides notified. An accept that wins the race aborts it.
   */
  async expireUnaccepted(now = new Date()) {
    const settings = await this.settings.get();
    const windowCutoff = addMinutes(now, -settings.acceptWindowMinutes);
    const startCutoff = addHours(now, ACCEPT_CLOSE_BEFORE_START_HOURS);
    // Coarse filter in SQL (either bound may have passed), exact deadline per item below.
    const rows = await this.prisma.bookingItem.findMany({
      where: {
        status: 'ACTIVE',
        acceptedAt: null,
        // A declined service waits for the admins (expireDeclined), not for an accept.
        declinedAt: null,
        booking: { status: { in: ['UPCOMING', 'IN_PROGRESS'] }, payments: { some: { status: 'PAID' } } },
        OR: [{ startsAt: { lt: startCutoff } }, { booking: { payments: { some: { status: 'PAID', paidAt: { lt: windowCutoff } } } } }],
      },
      select: {
        id: true,
        startsAt: true,
        assignedAt: true,
        bookingId: true,
        booking: { select: { customerId: true, depositHalalas: true, subtotalHalalas: true, payments: { where: { status: 'PAID' }, select: { paidAt: true } } } },
      },
      take: 200,
    });
    const byBooking = new Map<string, typeof rows>();
    for (const r of rows) {
      const paidAt = r.booking.payments.map((p) => p.paidAt).filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0];
      if (!paidAt || itemAcceptDeadline(paidAt, r.assignedAt, r.startsAt, settings.acceptWindowMinutes) > now) continue;
      byBooking.set(r.bookingId, [...(byBooking.get(r.bookingId) ?? []), r]);
    }
    let declined = 0;
    for (const [bookingId, items] of byBooking) {
      const b = items[0].booking;
      try {
        await this.cancelItems(bookingId, {
          itemIds: items.map((i) => i.id),
          allowedStatuses: ['UPCOMING', 'IN_PROGRESS'],
          by: 'system',
          reason: EXPERT_NO_RESPONSE,
          customerId: b.customerId,
          refundFor: (i) => this.depositShare(b, i.priceHalalas),
          unacceptedOnly: true,
        });
        declined += items.length;
        this.notifications.itemsExpiredUnaccepted(items.map((i) => i.id));
      } catch {
        // Accepted/cancelled meanwhile — the next tick re-reads.
      }
    }
    return declined;
  }

  /**
   * Declined services nobody re-assigned or cancelled by their start time: cancelled by the system with a full refund
   * of their deposit share (the customer is told the appointment was cancelled — not that the expert declined).
   */
  async expireDeclined(now = new Date()) {
    const rows = await this.prisma.bookingItem.findMany({
      where: { status: 'ACTIVE', declinedAt: { not: null }, startsAt: { lte: now }, booking: { status: { in: ['UPCOMING', 'IN_PROGRESS'] } } },
      select: {
        id: true,
        bookingId: true,
        booking: { select: { customerId: true, depositHalalas: true, subtotalHalalas: true, payments: { where: { status: 'PAID' }, select: { id: true } } } },
      },
      take: 100,
    });
    let cancelled = 0;
    for (const r of rows) {
      const paid = r.booking.payments.length > 0;
      try {
        await this.cancelItems(r.bookingId, {
          itemIds: [r.id],
          allowedStatuses: ['UPCOMING', 'IN_PROGRESS'],
          by: 'system',
          reason: EXPERT_DECLINED,
          customerId: r.booking.customerId,
          refundFor: (i) => (paid ? this.depositShare(r.booking, i.priceHalalas) : 0),
        });
        cancelled++;
        this.notifications.itemsDeclinedExpired([r.id]);
      } catch {
        // Re-assigned / cancelled meanwhile.
      }
    }
    return cancelled;
  }

  async review(customerId: string, bookingId: string, itemId: string, rating: number, text?: string) {
    const item = await this.prisma.bookingItem.findFirst({
      where: { id: itemId, bookingId, booking: { customerId } },
      select: { id: true, status: true, expertId: true, categoryId: true, startsAt: true, booking: { select: { cityId: true } }, review: { select: { id: true } } },
    });
    if (!item) throw notFound();
    if (item.status !== 'COMPLETED') throw badRequest('not_completed', 'يمكنك التقييم بعد انتهاء الخدمة');
    if (item.review) throw conflict('already_reviewed', 'تم تقييم هذه الخدمة من قبل');

    let pointsEarned = 0;
    await this.prisma.$transaction(async (tx) => {
      await tx.review.create({ data: { itemId, customerId, expertId: item.expertId, rating, text } });
      await tx.expertProfile.update({ where: { userId: item.expertId }, data: { ratingSum: { increment: rating }, ratingCount: { increment: 1 } } });
      // Review rewards set by the admin — once per reviewed service, whatever the rating.
      pointsEarned = await this.loyalty.award(tx, {
        trigger: 'REVIEW',
        userId: customerId,
        ref: itemId,
        bookingId,
        categoryId: item.categoryId,
        cityId: item.booking.cityId,
        expertId: item.expertId,
        rating,
        textLength: text?.trim().length ?? 0,
        serviceAt: item.startsAt,
      });
    });
    if (rating <= LOW_RATING) {
      this.adminAlerts.fire('reviewLow', async () => {
        const i = await this.prisma.bookingItem.findUniqueOrThrow({
          where: { id: itemId },
          select: { serviceName: true, expert: { select: { displayName: true } }, booking: { select: { number: true } } },
        });
        return [
          {
            kind: 'review_low',
            title: `تقييم منخفض (${rating}/5) — حجز ${bookingNo(i.booking.number)}`,
            body: `${i.serviceName} مع ${i.expert.displayName}${text?.trim() ? ` — «${text.trim()}»` : ''}`,
            href: '/complaints',
            dedupeKey: `review_low:${itemId}`,
          },
        ];
      });
    }
    return { ok: true, pointsEarned };
  }

  // ───────────── Expert ─────────────

  async listForExpert(expertId: string, status: 'upcoming' | 'completed' | 'cancelled', page: number, pageSize: number) {
    const where: Prisma.BookingItemWhereInput =
      status === 'upcoming'
        ? { expertId, status: 'ACTIVE', declinedAt: null, booking: { status: { in: ['UPCOMING', 'IN_PROGRESS'] } } }
        : status === 'completed'
          ? { expertId, status: 'COMPLETED' }
          : { expertId, status: 'CANCELLED' };
    const [rows, total] = await Promise.all([
      this.prisma.bookingItem.findMany({
        where,
        orderBy: { startsAt: status === 'upcoming' ? 'asc' : 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          serviceName: true,
          optionLabel: true,
          durationMinutes: true,
          priceHalalas: true,
          companions: true,
          startsAt: true,
          status: true,
          cancelledBy: true,
          cancelReason: true,
          acceptedAt: true,
          departedAt: true,
          commissionPct: true,
          exemptionId: true,
          earningHalalas: true,
          review: { select: { rating: true } },
          booking: {
            select: {
              number: true,
              cityId: true,
              payFull: true,
              commissionPct: true,
              // The address is only useful (and only shown) for upcoming visits.
              addressArea: status === 'upcoming',
              addressStreet: status === 'upcoming',
              latitude: status === 'upcoming',
              longitude: status === 'upcoming',
              depositHalalas: true,
              depositBaseHalalas: true,
              subtotalHalalas: true,
              customer: { select: { firstName: true, lastName: true } },
            },
          },
        },
      }),
      this.prisma.bookingItem.count({ where }),
    ]);
    return {
      items: rows.map(({ booking, ...r }) => ({
        ...r,
        number: bookingNumber(booking.number),
        customerName: [booking.customer.firstName, booking.customer.lastName].filter(Boolean).join(' ') || 'عميلة حواء',
        city: booking.cityId,
        address: status === 'upcoming' ? { area: booking.addressArea, street: booking.addressStreet, latitude: booking.latitude, longitude: booking.longitude } : null,
        // Her customer's deposit share before discounts: she collects price − this at the visit (discounts are on the platform).
        depositHalalas: Math.floor((booking.depositBaseHalalas * r.priceHalalas) / booking.subtotalHalalas),
        ...commissionView(booking, r),
      })),
      total,
      page,
      pageSize,
    };
  }

  /** One of her booking items (details screen). Scoped by expertId; the address is only returned while the visit is upcoming. */
  async getForExpert(expertId: string, itemId: string) {
    const r = await this.prisma.bookingItem.findFirst({
      where: { id: itemId, expertId },
      select: {
        id: true,
        serviceName: true,
        optionLabel: true,
        categoryId: true,
        durationMinutes: true,
        priceHalalas: true,
        companions: true,
        startsAt: true,
        status: true,
        cancelledBy: true,
        cancelReason: true,
        acceptedAt: true,
        departedAt: true,
        declinedAt: true,
        commissionPct: true,
        exemptionId: true,
        earningHalalas: true,
        review: { select: { rating: true } },
        booking: {
          select: {
            number: true,
            status: true,
            payFull: true,
            commissionPct: true,
            cityId: true,
            addressArea: true,
            addressStreet: true,
            latitude: true,
            longitude: true,
            depositHalalas: true,
            depositBaseHalalas: true,
            subtotalHalalas: true,
            customer: { select: { firstName: true, lastName: true } },
          },
        },
      },
    });
    if (!r) throw notFound();
    const { booking, declinedAt, ...rest } = r;
    // She declined it (waiting for the admins to re-assign it): shown to her as a service she declined.
    const item = declinedAt ? { ...rest, status: 'CANCELLED' as const, cancelledBy: 'expert' } : rest;
    const upcoming = item.status === 'ACTIVE' && ['UPCOMING', 'IN_PROGRESS'].includes(booking.status);
    return {
      ...item,
      /** Until when she can accept; after that the system declines it (null once accepted / not pending). */
      acceptBy: upcoming && !item.acceptedAt ? await this.acceptDeadlineOf(item.id) : null,
      // Same tab semantics as listForExpert.
      state: upcoming ? 'upcoming' : item.status === 'COMPLETED' ? 'completed' : item.status === 'CANCELLED' ? 'cancelled' : 'pending',
      number: bookingNumber(booking.number),
      customerName: [booking.customer.firstName, booking.customer.lastName].filter(Boolean).join(' ') || 'عميلة حواء',
      city: booking.cityId,
      address: upcoming
        ? { area: booking.addressArea, street: booking.addressStreet, latitude: booking.latitude, longitude: booking.longitude }
        : null,
      depositHalalas: Math.floor((booking.depositBaseHalalas * item.priceHalalas) / booking.subtotalHalalas),
      ...commissionView(booking, item),
      /** When «أنا في الطريق» becomes available (the app shows it from then). */
      departOpensAt: addHours(item.startsAt, -ON_THE_WAY_WINDOW_HOURS),
    };
  }

  /**
   * Expert confirms the service was delivered. Only her own item, only after it started, only once.
   * Her wallet is credited with her share of the deposit minus the platform commission.
   */
  async completeByExpert(expertId: string, itemId: string) {
    return this.completeItem({ id: itemId, expertId }, 'expert');
  }

  /** Step 1 — the expert accepts (confirms) a paid booking of hers. Only once; only before the appointment. */
  async acceptByExpert(expertId: string, itemId: string) {
    const item = await this.loadExpertItem(expertId, itemId);
    if (item.acceptedAt) throw conflict('already_accepted', 'تم قبول هذا الحجز من قبل');
    if (item.startsAt <= new Date()) throw badRequest('already_started', 'بدأ موعد هذه الخدمة');
    const deadline = await this.acceptDeadlineOf(itemId);
    if (deadline && deadline <= new Date()) throw badRequest('accept_expired', 'انتهت مهلة قبول هذا الحجز');
    const done = await this.prisma.bookingItem.updateMany({
      where: { id: itemId, expertId, status: 'ACTIVE', acceptedAt: null, booking: { status: { in: ['UPCOMING', 'IN_PROGRESS'] } } },
      data: { acceptedAt: new Date() },
    });
    if (done.count !== 1) throw conflict('booking_changed', 'تغيرت حالة الحجز، حدّثي الصفحة');
    this.notifications.itemAccepted(itemId);
    return this.getForExpert(expertId, itemId);
  }

  /**
   * Step 2 — she's heading to the customer. Opens ON_THE_WAY_WINDOW_HOURS before the appointment (not days early),
   * and stays open after the start time (she may be late). After this, completion is possible.
   */
  async departByExpert(expertId: string, itemId: string) {
    const item = await this.loadExpertItem(expertId, itemId);
    if (!item.acceptedAt) throw badRequest('not_accepted', 'اقبلي الحجز أولاً');
    if (item.departedAt) throw conflict('already_departed', 'سجّلتِ التوجه للعميلة من قبل');
    if (item.startsAt > addHours(new Date(), ON_THE_WAY_WINDOW_HOURS)) {
      throw badRequest('too_early', `يمكنك تسجيل التوجه للعميلة قبل الموعد بـ ${ON_THE_WAY_WINDOW_HOURS} ساعات كحد أقصى`);
    }
    const done = await this.prisma.bookingItem.updateMany({
      where: { id: itemId, expertId, status: 'ACTIVE', acceptedAt: { not: null }, departedAt: null, booking: { status: { in: ['UPCOMING', 'IN_PROGRESS'] } } },
      // Leaving now → she arrives after the travel time, but not before the appointment.
      data: { departedAt: new Date(), etaAt: maxDate(addHours(new Date(), TRAVEL_BUFFER_HOURS), item.startsAt) },
    });
    if (done.count !== 1) throw conflict('booking_changed', 'تغيرت حالة الحجز، حدّثي الصفحة');
    this.notifications.itemDeparted(itemId);
    return this.getForExpert(expertId, itemId);
  }

  /** Accept deadline of a service (null when the booking isn't paid yet). */
  async acceptDeadlineOf(itemId: string) {
    const [settings, item] = await Promise.all([
      this.settings.get(),
      this.prisma.bookingItem.findUnique({
        where: { id: itemId },
        select: {
          startsAt: true,
          assignedAt: true,
          booking: { select: { payments: { where: { status: 'PAID' }, orderBy: { paidAt: 'asc' }, take: 1, select: { paidAt: true } } } },
        },
      }),
    ]);
    const paidAt = item?.booking.payments[0]?.paidAt;
    return item && paidAt ? itemAcceptDeadline(paidAt, item.assignedAt, item.startsAt, settings.acceptWindowMinutes) : null;
  }

  /** Her ACTIVE service on a paid booking (scoped by expertId → someone else's item is a 404). */
  private async loadExpertItem(expertId: string, itemId: string) {
    const item = await this.prisma.bookingItem.findFirst({
      where: { id: itemId, expertId },
      select: { status: true, startsAt: true, acceptedAt: true, departedAt: true, declinedAt: true, booking: { select: { status: true } } },
    });
    if (!item) throw notFound();
    if (item.declinedAt) throw badRequest('declined', 'اعتذرتِ عن هذا الحجز');
    if (item.status !== 'ACTIVE' || !['UPCOMING', 'IN_PROGRESS'].includes(item.booking.status)) {
      throw badRequest('not_active', item.booking.status === 'PENDING_PAYMENT' ? 'لم تدفع العميلة العربون بعد' : 'هذا الحجز لم يعد قائماً');
    }
    return item;
  }

  /**
   * Admin confirms a service on the expert's behalf (e.g. overdue: she delivered it but forgot to confirm).
   * Same money flow as her own confirmation; audit-logged.
   */
  async completeByAdmin(admin: AdminPrincipal, bookingId: string, itemId: string, ip: string | null) {
    const r = await this.completeItem({ id: itemId, bookingId }, 'admin');
    await this.audit.log(admin, {
      action: 'booking_item_completed',
      area: 'bookings',
      targetType: 'booking',
      targetId: bookingId,
      meta: { itemId, earningHalalas: r.earningHalalas },
      ip,
    });
    return r;
  }

  private async completeItem(where: Prisma.BookingItemWhereInput & { id: string }, by: 'expert' | 'admin' | 'system') {
    const item = await this.prisma.bookingItem.findFirst({
      where,
      include: {
        booking: {
          select: {
            id: true,
            number: true,
            customerId: true,
            cityId: true,
            status: true,
            depositHalalas: true,
            depositBaseHalalas: true,
            subtotalHalalas: true,
            totalHalalas: true,
            commissionPct: true,
            couponId: true,
            pointsRedeemed: true,
            referralId: true,
          },
        },
      },
    });
    if (!item) throw notFound();
    const expertId = item.expertId;
    const itemId = item.id;
    if (item.status !== 'ACTIVE' || !['UPCOMING', 'IN_PROGRESS'].includes(item.booking.status)) {
      throw badRequest('not_completable', 'لا يمكن تأكيد هذا الحجز');
    }
    if (by === 'expert') {
      // Her steps go in order: accept → on the way → done. "On the way" opens shortly before the appointment,
      // so a service can't be marked delivered days early (wallet credit / points before the visit).
      if (!item.acceptedAt) throw badRequest('not_accepted', 'اقبلي الحجز أولاً');
      if (!item.departedAt) throw badRequest('not_departed', 'اضغطي «أنا في الطريق» عند التوجه للعميلة أولاً');
    } else if (item.startsAt > new Date()) {
      throw badRequest('not_started', 'لا يمكن التأكيد قبل موعد الخدمة');
    }

    const b = item.booking;
    const itemShare = item.priceHalalas / b.subtotalHalalas;
    // Her balance gets her share of what the customer paid online (deposit, or everything when payFull) before
    // discounts (coupon / points are the platform's cost, never hers), minus this service's commission (0 while
    // exempt). Negative (a deposit smaller than the commission — she collected the rest in cash) = commission debt.
    const { net } = serviceNet(b, item);
    // Customer's points use what she actually pays for this service (after coupon and points).
    const paidForItem = Math.floor(b.totalHalalas * itemShare);

    let fineHalalas = 0;
    /** What actually reached her balance (after commission debt and fines). */
    let credited = 0;
    await this.prisma.$transaction(async (tx) => {
      // Same lock as cancelItems: completion and cancellation of services in one booking are serialised.
      await tx.$queryRaw`SELECT id FROM "Booking" WHERE id = ${b.id}::uuid FOR UPDATE`;
      const done = await tx.bookingItem.updateMany({
        where: { id: itemId, expertId, status: 'ACTIVE', ...(by !== 'admin' ? { departedAt: { not: null } } : {}) },
        data: { status: 'COMPLETED', completedAt: new Date(), completedBy: by },
      });
      if (done.count !== 1) throw conflict('booking_changed', 'تغيرت حالة الحجز، حدّثي الصفحة');

      await tx.expertProfile.update({ where: { userId: expertId }, data: { completedCount: { increment: 1 } } });
      await tx.bookingItem.update({ where: { id: itemId }, data: { earningHalalas: net } });
      // Her profile row is locked for the debt read-modify-write (parallel completions of her services).
      const [{ commissionDebtHalalas: debt }] = await tx.$queryRaw<{ commissionDebtHalalas: number }[]>`
        SELECT "commissionDebtHalalas" FROM "ExpertProfile" WHERE "userId" = ${expertId}::uuid FOR UPDATE`;
      if (net > 0) {
        await tx.walletTxn.create({ data: { userId: expertId, kind: 'BOOKING_EARNING', amountHalalas: net, refId: itemId } });
        // Commission debt first, then open fines (PENALTY rows) — the balance only gets what's left.
        const debtTaken = Math.min(debt, net);
        if (debtTaken > 0) {
          await tx.expertProfile.update({ where: { userId: expertId }, data: { commissionDebtHalalas: { decrement: debtTaken } } });
          await tx.walletTxn.create({
            data: { userId: expertId, kind: 'COMMISSION_DEBT', amountHalalas: -debtTaken, refId: itemId, note: `سداد عمولة مستحقة من الحجز ${bookingNumber(b.number)}` },
          });
        }
        fineHalalas = await collectFines(tx, expertId, itemId, net - debtTaken, bookingNumber(b.number));
        credited = net - debtTaken - fineHalalas;
        await tx.user.update({ where: { id: expertId }, data: { walletBalance: { increment: credited } } });
      } else if (net < 0) {
        await tx.expertProfile.update({ where: { userId: expertId }, data: { commissionDebtHalalas: { increment: -net } } });
      }
      // Earning methods set by the admin: per service, first service, N-th service.
      const completedCount = await tx.bookingItem.count({ where: { status: 'COMPLETED', booking: { customerId: b.customerId } } });
      const event = {
        userId: b.customerId,
        bookingId: b.id,
        amountHalalas: paidForItem,
        categoryId: item.categoryId,
        cityId: b.cityId,
        expertId,
        serviceAt: item.startsAt,
        usedCoupon: !!b.couponId,
        usedPoints: b.pointsRedeemed > 0,
        completedCount,
      };
      await this.loyalty.award(tx, { ...event, trigger: 'BOOKING_COMPLETED', ref: itemId });
      await this.loyalty.award(tx, { ...event, trigger: 'FIRST_BOOKING', ref: b.customerId });
      await this.loyalty.award(tx, { ...event, trigger: 'BOOKING_MILESTONE', ref: b.customerId });
      // N services in a week / month / year, and invitations (app / expert link) that qualify on this service.
      await this.loyalty.awardPeriodCounts(tx, event);
      await this.loyalty.onServiceCompleted(tx, { ...event, referralId: b.referralId });
      const remaining = await tx.bookingItem.count({ where: { bookingId: b.id, status: 'ACTIVE' } });
      await tx.booking.updateMany({
        where: { id: b.id, status: { in: ['UPCOMING', 'IN_PROGRESS'] } },
        data: { status: remaining === 0 ? 'COMPLETED' : 'IN_PROGRESS' },
      });
    });
    // Her next customer learns when she'll arrive (after commit; never blocks or fails the completion).
    if (by === 'expert') await this.announceNextArrival(expertId).catch((e: Error) => this.logger.warn(`next arrival: ${e.message}`));
    if (fineHalalas > 0) this.notifications.fineCollected(expertId, fineHalalas, bookingNumber(b.number), itemId);
    return { ok: true, earningHalalas: credited, fineHalalas };
  }

  /**
   * After the expert finishes a service: her next active, paid service starting soon gets an expected arrival time =
   * now + travel time, but never before its appointment. Shown to that customer (countdown) and sent as a notification.
   * Only services starting within NEXT_ARRIVAL_WINDOW_HOURS after the travel time count as "next" (not tomorrow's).
   */
  private async announceNextArrival(expertId: string) {
    const now = new Date();
    const earliest = addHours(now, TRAVEL_BUFFER_HOURS);
    const next = await this.prisma.bookingItem.findFirst({
      where: {
        expertId,
        status: 'ACTIVE',
        declinedAt: null,
        departedAt: null,
        startsAt: { gte: addHours(now, -TRAVEL_BUFFER_HOURS), lte: addHours(earliest, NEXT_ARRIVAL_WINDOW_HOURS) },
        booking: { status: { in: ['UPCOMING', 'IN_PROGRESS'] } },
      },
      orderBy: { startsAt: 'asc' },
      select: { id: true, startsAt: true },
    });
    if (!next) return;
    const etaAt = next.startsAt > earliest ? next.startsAt : earliest;
    await this.prisma.bookingItem.updateMany({ where: { id: next.id, status: 'ACTIVE' }, data: { etaAt } });
    this.notifications.arrivalEta(next.id);
  }

  // ───────────── Change of time (تغيير الموعد) ─────────────

  /** Customer moves one of her services — while it's ≥ RESCHEDULE_MIN_HOURS away (or the expert is late), only into the expert's hours. */
  async rescheduleByCustomer(customerId: string, bookingId: string, itemId: string, date: string, slot: string) {
    await this.rescheduleItem({ bookingId, itemId, customerId, date, slot, by: 'customer' });
    return this.getForCustomer(customerId, bookingId);
  }

  /** Admin moves a service at any time (still in the future, never onto a taken slot). May go outside her weekly hours. */
  async rescheduleByAdmin(admin: AdminPrincipal, bookingId: string, itemId: string, date: string, slot: string, reason: string, ip: string | null) {
    await this.rescheduleItem({ bookingId, itemId, date, slot, by: 'admin', reason, audit: { admin, ip } });
  }

  /**
   * Moves one service in a single transaction: booking row locked (same lock as cancel/complete), the service's
   * hours released and the new ones claimed through SlotLock (PK expertId+hour → a parallel booking of the same hour
   * fails), with the same availability / travel-time rules as a new booking.
   */
  private async rescheduleItem(o: {
    bookingId: string;
    itemId: string;
    customerId?: string;
    date: string;
    slot: string;
    by: 'customer' | 'admin';
    reason?: string;
    audit?: { admin: AdminPrincipal; ip: string | null };
  }) {
    let startsAt: Date;
    try {
      startsAt = riyadhToUtc(o.date, o.slot);
    } catch {
      throw badRequest('invalid_date', 'التاريخ غير صحيح');
    }
    const settings = await this.settings.get();
    const now = new Date();
    if (o.by === 'customer') {
      if (startsAt < addHours(now, settings.minLeadHours)) throw badRequest('too_soon', 'هذا الموعد قريب جداً، اختاري موعداً لاحقاً');
      if (startsAt > addHours(now, settings.maxAdvanceDays * 24)) throw badRequest('too_far', 'لا يمكن الحجز لهذا التاريخ بعد');
    } else if (startsAt <= now) {
      throw badRequest('in_past', 'اختاري موعداً في المستقبل');
    }

    try {
      await this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "Booking" WHERE id = ${o.bookingId}::uuid FOR UPDATE`;
          const owner = await tx.booking.findUnique({ where: { id: o.bookingId }, select: { customerId: true } });
          const item = await tx.bookingItem.findFirst({
            where: { id: o.itemId, bookingId: o.bookingId, ...(o.customerId ? { booking: { customerId: o.customerId } } : {}) },
            select: {
              id: true,
              expertId: true,
              startsAt: true,
              durationMinutes: true,
              status: true,
              departedAt: true,
              etaAt: true,
              declinedAt: true,
              booking: { select: { status: true, number: true } },
            },
          });
          if (!item) throw notFound();
          if (item.status !== 'ACTIVE' || !['UPCOMING', 'IN_PROGRESS'].includes(item.booking.status)) {
            throw badRequest('not_reschedulable', item.booking.status === 'PENDING_PAYMENT' ? 'ادفعي العربون أولاً لتأكيد الحجز' : 'لا يمكن تغيير موعد هذه الخدمة');
          }
          // The 24h limit doesn't apply while the expert is late — changing the time is one of the options she's offered.
          const late = lateSince({ ...item, bookingStatus: item.booking.status }, now);
          if (o.by === 'customer' && !late && item.startsAt < addHours(now, RESCHEDULE_MIN_HOURS)) {
            throw badRequest('reschedule_too_late', `يمكن تغيير الموعد حتى ${RESCHEDULE_MIN_HOURS} ساعة قبل الخدمة — تواصلي مع الدعم`);
          }
          // A declined service waits for the admins to give it to another expert first.
          if (item.declinedAt) throw badRequest('not_reschedulable', 'لا يمكن تغيير موعد هذه الخدمة حالياً — تواصلي مع الدعم');
          if (item.startsAt.getTime() === startsAt.getTime()) throw badRequest('same_time', 'هذا هو الموعد الحالي');
          await this.pricing.lockExperts(tx, [item.expertId]);

          // Release this service's own hours first, so the new slot may overlap the old one (e.g. one hour later).
          await tx.slotLock.deleteMany({ where: { itemId: item.id } });
          const hours = coveredHours(startsAt, item.durationMinutes);
          const travel = travelHours(startsAt, item.durationMinutes);
          await this.pricing.assertSlotsOpen(item.expertId, hours, travel, tx, { skipWeeklyHours: o.by === 'admin', customerId: owner?.customerId });
          await tx.slotLock.createMany({ data: [...hours, ...travel].map((h) => ({ expertId: item.expertId, startsAt: h, itemId: item.id })) });

          await tx.bookingItem.update({
            where: { id: item.id },
            // Still confirmed at the new time (no accept step); her «في الطريق» starts over.
            data: { startsAt, previousStartsAt: item.startsAt, rescheduledAt: now, rescheduledBy: o.by, rescheduleCount: { increment: 1 }, acceptedAt: now, departedAt: null, etaAt: null },
          });
          if (o.audit) {
            await this.audit.log(
              o.audit.admin,
              {
                action: 'booking_rescheduled',
                area: 'bookings',
                targetType: 'booking',
                targetId: o.bookingId,
                meta: { itemId: item.id, from: item.startsAt.toISOString(), to: startsAt.toISOString(), reason: o.reason ?? null },
                ip: o.audit.ip,
              },
              tx,
            );
          }
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000 },
      );
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('slot_taken', 'تم حجز هذا الموعد للتو، اختاري وقتاً آخر');
      throw e;
    }
    this.notifications.itemRescheduled(o.itemId, o.by);
  }

  // ───────────── Admin: one service ─────────────

  /**
   * Admin cancels ONE service. refund: 'full' = its whole deposit share back to the customer's wallet, 'none' = nothing.
   * expertNoShow: the expert didn't come → also a warning on her profile (counted, with the reason).
   */
  async cancelItemByAdmin(
    admin: AdminPrincipal,
    bookingId: string,
    itemId: string,
    body: { reason: string; refund: 'full' | 'none'; expertNoShow: boolean },
    ip: string | null,
  ) {
    const { booking, paid } = await this.loadForCancel({ id: bookingId });
    const item = booking.items.find((i) => i.id === itemId);
    if (!item) throw notFound();
    if (!['PENDING_PAYMENT', 'UPCOMING', 'IN_PROGRESS'].includes(booking.status) || item.status !== 'ACTIVE') {
      throw badRequest('not_cancellable', 'لا يمكن إلغاء هذه الخدمة');
    }
    const reason = body.expertNoShow ? `لم تحضر الخبيرة — ${body.reason}` : body.reason;
    await this.cancelItems(booking.id, {
      itemIds: [item.id],
      allowedStatuses: ['PENDING_PAYMENT', 'UPCOMING', 'IN_PROGRESS'],
      by: 'admin',
      reason,
      customerId: booking.customerId,
      refundFor: (i) => (paid > 0 && body.refund === 'full' ? this.depositShare(booking, i.priceHalalas) : 0),
      audit: { admin, ip },
    });
    if (body.expertNoShow) {
      await this.prisma.$transaction(async (tx) => {
        await tx.expertProfile.update({ where: { userId: item.expertId }, data: { warnings: { increment: 1 } } });
        await tx.expertNote.create({
          data: { expertId: item.expertId, kind: 'WARNING', text: `عدم الحضور لحجز ${bookingNumber(booking.number)} — ${body.reason}`, adminId: admin.id },
        });
        await this.audit.log(
          admin,
          { action: 'expert_warned', area: 'experts', targetType: 'expert', targetId: item.expertId, meta: { reason: 'no_show', bookingId }, ip },
          tx,
        );
      });
      this.notifications.expertWarned(item.expertId, `عدم الحضور لحجز ${bookingNumber(booking.number)} — ${body.reason}`);
    }
  }

  /**
   * Closes services the expert set off for («في الطريق») but never marked done, `autoCompleteHours` after they ended:
   * same effects as her own completion (review opens, her share is credited, points), completedBy = 'system'.
   * Services she never set off for are NOT auto-completed — they stay «متأخرة» for an admin (delivered / no-show / cancel).
   */
  async autoComplete(now = new Date()) {
    const settings = await this.settings.get();
    const due = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT i.id FROM "BookingItem" i JOIN "Booking" b ON b.id = i."bookingId"
      WHERE i.status = 'ACTIVE' AND i."departedAt" IS NOT NULL AND b.status IN ('UPCOMING','IN_PROGRESS')
        AND i."startsAt" + make_interval(mins => i."durationMinutes") + make_interval(hours => ${settings.autoCompleteHours}) < ${now}
      ORDER BY i."startsAt" LIMIT 100`;
    let done = 0;
    for (const { id } of due) {
      try {
        await this.completeItem({ id }, 'system');
        done++;
      } catch {
        // Completed / cancelled meanwhile — fine.
      }
    }
    return done;
  }

  /** Booking ids with at least one overdue service (ended + grace, still ACTIVE). */
  async overdueBookingIds(limit = 5000) {
    const rows = await this.prisma.$queryRaw<{ bookingId: string }[]>`
      SELECT DISTINCT i."bookingId" FROM "BookingItem" i JOIN "Booking" b ON b.id = i."bookingId"
      WHERE i.status = 'ACTIVE' AND b.status IN ('UPCOMING','IN_PROGRESS')
        AND i."startsAt" + make_interval(mins => i."durationMinutes" + ${OVERDUE_GRACE_MINUTES}) < now()
      LIMIT ${limit}`;
    return rows.map((r) => r.bookingId);
  }
}
