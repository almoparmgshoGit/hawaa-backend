import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';

import { badRequest, conflict } from '../common/errors.js';
import { addMinutes, riyadhToUtc } from '../common/time.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import type { HoldInput } from './bookings.schemas.js';
import { PricingService } from './pricing.service.js';

/** How long a picked time stays reserved for her before she pays (user rule, 2026-11-21). */
export const SLOT_HOLD_MINUTES = 10;
/** The payment page always gets at least this long, even when she confirms in the last seconds of a hold. */
export const PAYMENT_GRACE_MINUTES = 3;
/** Holds one customer may have at once (= max services per booking) — nobody can sit on a whole calendar. */
const MAX_ACTIVE_HOLDS = 5;

export type HoldCheckItem = { holdId: string; expertId: string; serviceId: string; optionId?: string; companions: number; date: string; slot: string };

/**
 * Temporary reservations of a picked time while the customer finishes her cart (several experts may be involved,
 * each picked at a different moment). A hold is hers for SLOT_HOLD_MINUTES; after that the time is free for others
 * and she has to pick again — the same time works if nobody took it.
 *
 * Race safety: every writer of an expert's calendar (holds, bookings, reschedules) runs under the same per-expert
 * advisory lock (PricingService.lockExperts) and re-checks SlotLock + other customers' live holds inside it.
 */
@Injectable()
export class SlotHoldsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('SlotHolds');
  private sweeper?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
    private readonly settings: SettingsService,
  ) {}

  onModuleInit() {
    // Housekeeping only — expired holds are already ignored everywhere.
    this.sweeper = setInterval(() => {
      this.prisma.slotHold
        .deleteMany({ where: { expiresAt: { lt: addMinutes(new Date(), -5) } } })
        .catch((e: Error) => this.logger.error(`cleanup failed: ${e.message}`));
    }, 60_000);
    this.sweeper.unref();
  }

  onModuleDestroy() {
    clearInterval(this.sweeper);
  }

  /** Reserves a time for 10 minutes. `replaceHoldId`: she is changing the time of a service already in her cart. */
  async hold(customerId: string, input: HoldInput) {
    const settings = await this.settings.get();
    const city = await this.prisma.city.findFirst({ where: { id: input.cityId, enabled: true }, select: { id: true } });
    if (!city) throw badRequest('city_unavailable', 'الخدمة غير متاحة في هذه المدينة');

    const hold = await this.prisma.$transaction(
      async (tx) => {
        await this.pricing.lockExperts(tx, [input.expertId]);
        const now = new Date();
        // Her own old hold for this cart line goes first, so she can move to an overlapping (or the same) time.
        if (input.replaceHoldId) await tx.slotHold.deleteMany({ where: { id: input.replaceHoldId, customerId } });

        const active = await tx.slotHold.count({ where: { customerId, expiresAt: { gt: now } } });
        if (active >= MAX_ACTIVE_HOLDS) throw conflict('too_many_holds', 'وصلتِ للحد الأقصى من الخدمات في السلة، أكملي الحجز أو احذفي خدمة');

        // Same checks as a booking: service/option/city, lead time, weekly hours, booked + held hours, travel time.
        const item = await this.pricing.priceItem(input, input.cityId, settings, tx, customerId);

        // Her other services with the same expert can't overlap this one.
        const mine = await tx.slotHold.count({
          where: { customerId, expertId: input.expertId, expiresAt: { gt: now }, hours: { hasSome: item.hours } },
        });
        if (mine) throw conflict('items_overlap', 'اخترتِ هذا الوقت لخدمة أخرى مع نفس الخبيرة في سلتك');

        return tx.slotHold.create({
          data: {
            customerId,
            expertId: input.expertId,
            serviceId: item.serviceId,
            optionId: item.optionId,
            companions: item.companions,
            startsAt: item.startsAt,
            hours: item.hours,
            travel: item.travel,
            expiresAt: addMinutes(now, SLOT_HOLD_MINUTES),
          },
          select: { id: true, startsAt: true, expiresAt: true },
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000 },
    );
    return { id: hold.id, startsAt: hold.startsAt.toISOString(), expiresAt: hold.expiresAt.toISOString(), minutes: SLOT_HOLD_MINUTES };
  }

  /** She removed the service from her cart (or left without adding it) → the time is free again right away. */
  async release(customerId: string, ids: string[]) {
    const r = await this.prisma.slotHold.deleteMany({ where: { id: { in: ids }, customerId } });
    return { released: r.count };
  }

  /**
   * Booking creation: every service must come with a live hold of HERS for exactly that expert, service, option,
   * people and time. Must run inside the transaction, after lockExperts(). Returns the earliest expiry.
   */
  async assertHeld(tx: Prisma.TransactionClient, customerId: string, items: HoldCheckItem[]) {
    const now = new Date();
    const holds = await tx.slotHold.findMany({ where: { id: { in: items.map((i) => i.holdId) }, customerId } });
    const byId = new Map(holds.map((h) => [h.id, h]));
    let earliest: Date | null = null;
    for (const it of items) {
      const h = byId.get(it.holdId);
      let startsAt: Date | null = null;
      try {
        startsAt = riyadhToUtc(it.date, it.slot);
      } catch {
        /* mismatch below */
      }
      const matches =
        !!h &&
        h.expertId === it.expertId &&
        h.serviceId === it.serviceId &&
        (h.optionId ?? undefined) === it.optionId &&
        h.companions === it.companions &&
        h.startsAt.getTime() === startsAt?.getTime();
      if (!h || !matches || h.expiresAt <= now) {
        throw conflict('hold_expired', `انتهت مدة حجز الموعد المؤقت (${SLOT_HOLD_MINUTES} دقائق) — اختاري الموعد من جديد`);
      }
      if (!earliest || h.expiresAt < earliest) earliest = h.expiresAt;
    }
    return earliest;
  }

  /** The holds became real SlotLock rows of the booking. */
  consume(tx: Prisma.TransactionClient, customerId: string, ids: string[]) {
    return tx.slotHold.deleteMany({ where: { id: { in: ids }, customerId } });
  }
}
