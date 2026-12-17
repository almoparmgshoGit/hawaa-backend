import { Injectable } from '@nestjs/common';

import { badRequest, conflict, serviceUnavailable } from '../common/errors.js';
import { addHours, coveredHours, inTimeOff, riyadhToUtc, travelHours, utcToRiyadh } from '../common/time.js';
import type { Coupon, PlatformSettings, Prisma } from '../generated/prisma/client.js';
import { LoyaltyService } from '../loyalty/loyalty.service.js';
import { notPaused } from '../experts/penalties.js';
import { catalogVisible, liveOptions } from '../experts/service-types.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import type { QuoteInput } from './bookings.schemas.js';

type Db = PrismaService | Prisma.TransactionClient;

export type PricedItem = {
  expertId: string;
  expertName: string;
  serviceId: string;
  serviceName: string;
  optionId: string | null;
  optionLabel: string | null;
  categoryId: string;
  companions: number;
  unitHalalas: number;
  priceHalalas: number;
  durationMinutes: number;
  startsAt: Date;
  /** Hours the service itself takes (must be in the expert's weekly hours). */
  hours: Date[];
  /** Travel hours right after the service (must be free; needn't be in her weekly hours). */
  travel: Date[];
  /** Everything this item locks: service hours + travel hours, minus travel hours another item of the same
   *  booking already uses with the same expert (same customer, same place → no travel between them). */
  lockHours: Date[];
};

export type Quote = {
  items: PricedItem[];
  subtotalHalalas: number;
  discountHalalas: number;
  totalHalalas: number;
  /** Paid online = depositBase − coupon − points. */
  depositHalalas: number;
  /** Paid online before discounts: depositPct of the subtotal, or the whole subtotal when payFull. */
  depositBaseHalalas: number;
  /** She pays everything online now (nothing at the visit). */
  payFull: boolean;
  commissionPct: number;
  coupon: Coupon | null;
  /** Loyalty points: what she has, what this booking could use, and what was applied (when usePoints). */
  points: { available: number; usable: number; usableHalalas: number; minRedeem: number; redeemed: number; halalas: number };
};

const COUPON_INVALID = () => badRequest('coupon_invalid', 'كود الخصم غير صالح');

/**
 * Server-side pricing — the single source of truth for every amount in a booking.
 * Validates each item against the DB (service belongs to that expert, is active, option belongs to the
 * service, expert serves the city, slot is within the expert's availability and free), then applies the coupon.
 */
@Injectable()
export class PricingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly loyalty: LoyaltyService,
  ) {}

  async quote(customerId: string, input: QuoteInput, db: Db = this.prisma): Promise<Quote> {
    const settings = await this.settings.get();
    if (settings.maintenanceMode) throw serviceUnavailable('maintenance', 'الحجز متوقف مؤقتاً للصيانة — حاولي لاحقاً');
    const city = await db.city.findFirst({ where: { id: input.cityId, enabled: true }, select: { id: true } });
    if (!city) throw badRequest('city_unavailable', 'الخدمة غير متاحة في هذه المدينة');

    const items: PricedItem[] = [];
    for (const raw of input.items) items.push(await this.priceItem(raw, input.cityId, settings, db, customerId));

    // No overlapping service hours for the same expert inside one request.
    const seen = new Set<string>();
    for (const it of items) {
      for (const h of it.hours) {
        const key = `${it.expertId}@${h.toISOString()}`;
        if (seen.has(key)) throw badRequest('items_overlap', 'يوجد تعارض في المواعيد المختارة');
        seen.add(key);
      }
    }
    // Travel hours: skipped when the same expert serves this booking in that hour anyway (back-to-back services
    // at one address), and never locked twice.
    for (const it of items) {
      const own = it.travel.filter((h) => {
        const key = `${it.expertId}@${h.toISOString()}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      it.lockHours = [...it.hours, ...own];
    }

    const subtotalHalalas = items.reduce((s, i) => s + i.priceHalalas, 0);
    if (subtotalHalalas < settings.minBookingHalalas) throw badRequest('below_minimum', 'قيمة الحجز أقل من الحد الأدنى');

    // Owner rule (2026-11-21): discounts come off the DEPOSIT only. The deposit is computed on the full price, the coupon
    // and points reduce what she pays online, and the expert is still paid on the full price (the platform bears it).
    // Coupon and points are worked out on the deposit in both payment modes, so paying in full never changes the
    // discount (or what the platform bears) — it only moves the rest of the price from the visit to now.
    const depositPartHalalas = Math.min(subtotalHalalas, Math.ceil((subtotalHalalas * settings.depositPct) / 100));

    let coupon: Coupon | null = null;
    let discountHalalas = 0;
    if (input.couponCode) {
      coupon = await db.coupon.findUnique({ where: { code: input.couponCode } });
      discountHalalas = await this.couponDiscount(coupon, customerId, input.cityId, items, subtotalHalalas, depositPartHalalas, db);
    }

    // Points apply after the coupon, capped at pointsMaxDiscountPct of the deposit that's left.
    const available = settings.loyaltyEnabled ? await this.loyalty.available(customerId, db) : 0;
    const usable = this.loyalty.redemptionFor(available, depositPartHalalas - discountHalalas, settings);
    const applied = input.usePoints ? usable : { points: 0, halalas: 0 };

    // total = what she pays overall; deposit = what she pays now. total − deposit = subtotal − depositBase (paid to the expert at the visit).
    const totalHalalas = subtotalHalalas - discountHalalas - applied.halalas;
    const payFull = !!input.payFull;
    const depositBaseHalalas = payFull ? subtotalHalalas : depositPartHalalas;
    const depositHalalas = depositBaseHalalas - discountHalalas - applied.halalas;
    return {
      items,
      subtotalHalalas,
      discountHalalas,
      totalHalalas,
      depositHalalas,
      depositBaseHalalas,
      payFull,
      commissionPct: settings.commissionPct,
      coupon,
      points: {
        available,
        usable: usable.points,
        usableHalalas: usable.halalas,
        minRedeem: settings.pointsMinRedeem,
        redeemed: applied.points,
        halalas: applied.halalas,
      },
    };
  }

  /** `customerId`: her own slot holds don't count as taken (she is the one holding them). */
  async priceItem(raw: QuoteInput['items'][number], cityId: string, settings: PlatformSettings, db: Db, customerId?: string): Promise<PricedItem> {

    const service = await db.expertService.findFirst({
      where: {
        id: raw.serviceId,
        expertId: raw.expertId, // the service must belong to THIS expert (no mixing ids across experts)
        active: true,
        deletedAt: null,
        blockedAt: null,
        category: { active: true },
        ...catalogVisible(), // a service still waiting for its تصنيف can't be booked
        expert: { status: 'ACTIVE', user: { status: 'ACTIVE', role: 'EXPERT' }, ...notPaused() },
      },
      include: { options: { where: liveOptions() }, expert: { select: { displayName: true, serviceCityIds: true } } },
    });
    if (!service) throw badRequest('service_unavailable', 'الخدمة غير متاحة');
    if (service.expert.serviceCityIds.length && !service.expert.serviceCityIds.includes(cityId)) {
      throw badRequest('expert_not_in_city', 'الخبيرة لا تقدم خدماتها في هذه المدينة');
    }

    let unit = service.discountHalalas ?? service.priceHalalas;
    let option: (typeof service.options)[number] | undefined;
    // One price for every صنف («سعر واحد لكل الأصناف»): the app doesn't ask her to pick one — no option is fine.
    const onePrice = service.options.length > 0 && service.options.every((o) => o.priceHalalas === service.options[0].priceHalalas);
    if (service.options.length && !(onePrice && !raw.optionId)) {
      option = service.options.find((o) => o.id === raw.optionId);
      if (!option) throw badRequest('option_required', 'اختاري أحد الخيارات المتاحة للخدمة');
      unit = option.priceHalalas;
    } else if (onePrice) {
      unit = service.options[0].priceHalalas;
    } else if (raw.optionId) {
      throw badRequest('option_invalid', 'الخيار غير متاح لهذه الخدمة');
    }

    const persons = 1 + raw.companions;
    let startsAt: Date;
    try {
      startsAt = riyadhToUtc(raw.date, raw.slot);
    } catch {
      throw badRequest('invalid_date', 'التاريخ غير صحيح');
    }
    const now = new Date();
    if (startsAt < addHours(now, settings.minLeadHours)) throw badRequest('too_soon', 'هذا الموعد قريب جداً، اختاري موعداً لاحقاً');
    if (startsAt > addHours(now, settings.maxAdvanceDays * 24)) throw badRequest('too_far', 'لا يمكن الحجز لهذا التاريخ بعد');

    const durationMinutes = service.durationMinutes * persons;
    const hours = coveredHours(startsAt, durationMinutes);
    const travel = travelHours(startsAt, durationMinutes);
    await this.assertSlotsOpen(raw.expertId, hours, travel, db, { customerId });

    return {
      expertId: raw.expertId,
      expertName: service.expert.displayName,
      serviceId: service.id,
      serviceName: service.name,
      optionId: option?.id ?? null,
      optionLabel: option?.label ?? null,
      categoryId: service.categoryId,
      companions: raw.companions,
      unitHalalas: unit,
      priceHalalas: unit * persons,
      durationMinutes,
      startsAt,
      hours,
      travel,
      lockHours: hours, // final value set in quote() once all items are known
    };
  }

  /**
   * The START hour must be in the expert's weekly availability; the hours after it may run past her hours (user,
   * 2026-12-17: many companions = a long service, it just continues) but must stay on the same day, outside her time
   * off, and not locked / held by another booking. Every service hour is still locked by the booking; the travel
   * hours after it must not be locked either (so she can reach the next customer, and the next booking's own
   * travel time isn't eaten). Her days / hours off (إجازات) count as closed too. `skipWeeklyHours`: an admin moving a
   * booking after agreeing it with the expert (skips both the weekly hours and the time-off).
   */
  async assertSlotsOpen(
    expertId: string,
    hours: Date[],
    travel: Date[],
    db: Db,
    opts: { skipWeeklyHours?: boolean; customerId?: string } = {},
  ) {
    const local = hours.map(utcToRiyadh);
    if (!opts.skipWeeklyHours && local.length) {
      const [first] = local;
      const startOpen = await db.availability.count({ where: { expertId, weekday: first.weekday, slot: first.slot } });
      if (!startOpen) throw conflict('slot_unavailable', 'الموعد غير متاح، اختاري وقتاً آخر');
      if (local.some((l) => l.date !== first.date)) throw conflict('past_midnight', 'مدة الخدمة مع المرافقات تتجاوز منتصف الليل، اختاري وقتاً أبكر');
    }
    if (!opts.skipWeeklyHours) {
      const offs = await db.expertTimeOff.findMany({
        where: { expertId, date: { in: [...new Set(local.map((l) => l.date))] } },
        select: { date: true, fromSlot: true, toSlot: true },
      });
      if (local.some((l) => inTimeOff(offs, l.date, l.slot))) throw conflict('expert_time_off', 'الخبيرة في إجازة في هذا الموعد، اختاري وقتاً آخر');
    }

    const taken = await db.slotLock.count({ where: { expertId, startsAt: { in: hours } } });
    if (taken) {
      // Taken by HER OWN booking still waiting for payment (she left before paying and came back to the cart):
      // tell her to finish paying it — not "someone took it".
      const mine =
        opts.customerId &&
        (await db.slotLock.count({
          where: { expertId, startsAt: { in: hours }, item: { booking: { customerId: opts.customerId, status: 'PENDING_PAYMENT' } } },
        }));
      if (mine) throw conflict('own_unpaid_booking', 'لديكِ حجز بهذا الموعد بانتظار الدفع — أكملي الدفع من «طلباتي»');
      throw conflict('slot_taken', 'تم حجز هذا الموعد للتو، اختاري وقتاً آخر');
    }
    const travelTaken = await db.slotLock.count({ where: { expertId, startsAt: { in: travel } } });
    if (travelTaken) throw conflict('no_travel_time', 'هذا الموعد قريب من حجز آخر للخبيرة ولا يترك وقتاً للتنقل، اختاري وقتاً آخر');

    // Times other customers are holding (10-minute holds while they finish their cart) count as taken too.
    const others = { expertId, expiresAt: { gt: new Date() }, ...(opts.customerId ? { customerId: { not: opts.customerId } } : {}) };
    const held = await db.slotHold.count({ where: { ...others, OR: [{ hours: { hasSome: hours } }, { travel: { hasSome: hours } }] } });
    if (held) throw conflict('slot_held', 'هذا الموعد محجوز مؤقتاً لعميلة أخرى، اختاري وقتاً آخر أو حاولي بعد دقائق');
    const heldTravel = travel.length
      ? await db.slotHold.count({ where: { ...others, OR: [{ hours: { hasSome: travel } }, { travel: { hasSome: travel } }] } })
      : 0;
    if (heldTravel) throw conflict('no_travel_time', 'هذا الموعد قريب من حجز آخر للخبيرة ولا يترك وقتاً للتنقل، اختاري وقتاً آخر');
  }

  /**
   * Serializes every writer of an expert's calendar (slot holds, bookings, reschedules) for the rest of the
   * transaction. Sorted → no deadlocks when one booking covers several experts.
   */
  async lockExperts(tx: Prisma.TransactionClient, expertIds: string[]) {
    for (const id of [...new Set(expertIds)].sort()) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`slots:${id}`}))`;
    }
  }

  /**
   * Coupon value — taken from the deposit, never from the expert's price: a percentage is a percentage of the deposit
   * (of the coupon's category share of it), a fixed amount is capped at that deposit.
   */
  private async couponDiscount(
    coupon: Coupon | null,
    customerId: string,
    cityId: string,
    items: PricedItem[],
    subtotal: number,
    depositBase: number,
    db: Db,
  ) {
    const now = new Date();
    if (!coupon || !coupon.enabled || coupon.draft) throw COUPON_INVALID();
    if ((coupon.startsAt && coupon.startsAt > now) || (coupon.endsAt && coupon.endsAt < now)) throw COUPON_INVALID();
    if (coupon.usageLimit !== null && coupon.usedCount >= coupon.usageLimit) throw badRequest('coupon_exhausted', 'انتهى عدد مرات استخدام الكود');
    if (coupon.cityId && coupon.cityId !== cityId) throw COUPON_INVALID();

    const used = await db.couponRedemption.count({ where: { couponId: coupon.id, customerId, booking: { status: { not: 'CANCELLED' } } } });
    if (used >= coupon.perCustomer) throw badRequest('coupon_used', 'استخدمتِ هذا الكود من قبل');
    if (coupon.newCustomersOnly) {
      const previous = await db.booking.count({ where: { customerId, status: { in: ['UPCOMING', 'IN_PROGRESS', 'COMPLETED'] } } });
      if (previous) throw badRequest('coupon_new_only', 'الكود مخصص للعميلات الجدد');
    }

    const eligible = coupon.categoryId ? items.filter((i) => i.categoryId === coupon.categoryId).reduce((s, i) => s + i.priceHalalas, 0) : subtotal;
    if (!eligible) throw COUPON_INVALID();
    if (coupon.minTotalHalalas && subtotal < coupon.minTotalHalalas) throw badRequest('coupon_min_total', 'قيمة الحجز أقل من الحد الأدنى للكود');
    // The part of the deposit that belongs to the coupon's services.
    const base = subtotal > 0 ? Math.floor((depositBase * eligible) / subtotal) : 0;
    if (!base) throw badRequest('coupon_no_deposit', 'لا يوجد عربون يمكن تطبيق الخصم عليه');

    let discount = coupon.kind === 'PERCENT' ? Math.floor((base * coupon.value) / 100) : coupon.value;
    if (coupon.maxDiscountHalalas) discount = Math.min(discount, coupon.maxDiscountHalalas);
    return Math.max(0, Math.min(discount, base));
  }
}
