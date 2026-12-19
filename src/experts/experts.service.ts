import { Injectable } from '@nestjs/common';

import { badRequest, notFound } from '../common/errors.js';
import { type Pagination, paginate } from '../common/schemas.js';
import { coveredHours, inTimeOff, riyadhToUtc, TRAVEL_BUFFER_HOURS, travelHours, utcToRiyadh } from '../common/time.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { PUBLIC_PHOTO, PUBLIC_PORTFOLIO } from './service-photos.js';
import { notPaused } from './penalties.js';
import { catalogVisible, liveOptions, SERVICE_ORDER } from './service-types.js';

const DAY_MS = 86_400_000;
/** Longest range /available-days serves (the admin can allow booking up to 365 days ahead). */
const MAX_RANGE_DAYS = 366;

/** Only experts that customers may see and book. */
const visibleExpert = (id?: string): Prisma.ExpertProfileWhereInput => ({
  ...(id ? { userId: id } : {}),
  status: 'ACTIVE',
  user: { status: 'ACTIVE', role: 'EXPERT' },
  // عقوبة إيقاف استقبال الطلبات.
  ...notPaused(),
});

const bookableService = (categoryId?: string, typeId?: string): Prisma.ExpertServiceWhereInput => ({
  active: true,
  deletedAt: null,
  blockedAt: null, // hidden by an admin
  category: { active: true },
  ...(categoryId ? { categoryId } : {}),
  ...(typeId ? { typeId } : {}),
  ...catalogVisible(), // in a category with types: only services that are one of them
});

const rating = (sum: number, count: number) => (count ? Math.round((sum / count) * 10) / 10 : null);

type PricedService = { priceHalalas: number; discountHalalas: number | null; options: { priceHalalas: number }[] };
const servicePrice = (s: PricedService) =>
  s.options.length ? Math.min(...s.options.map((o) => o.priceHalalas)) : (s.discountHalalas ?? s.priceHalalas);

/** Public expert directory — returns display data only (no phone, no payout data, no internal counters). */
@Injectable()
export class ExpertsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  /** `type`: تصنيف — only experts offering that type (the category page's type chips). */
  async list(q: Pagination & { category?: string; type?: string; city?: string }) {
    const where: Prisma.ExpertProfileWhereInput = {
      ...visibleExpert(),
      ...(q.city ? { serviceCityIds: { has: q.city } } : {}),
      services: { some: bookableService(q.category, q.type) },
    };
    const [total, rows] = await Promise.all([
      this.prisma.expertProfile.count({ where }),
      this.prisma.expertProfile.findMany({
        where,
        orderBy: [{ completedCount: 'desc' }, { userId: 'asc' }],
        ...paginate(q),
        select: {
          userId: true,
          displayName: true,
          avatarFileId: true,
          serviceCityId: true,
          serviceCityIds: true,
          ratingSum: true,
          ratingCount: true,
          completedCount: true,
          services: {
            where: bookableService(q.category, q.type),
            select: { priceHalalas: true, discountHalalas: true, options: { where: liveOptions(), select: { priceHalalas: true } } },
          },
        },
      }),
    ]);
    return {
      total,
      page: q.page,
      pageSize: q.pageSize,
      items: rows.map((e) => ({
        id: e.userId,
        displayName: e.displayName,
        avatarFileId: e.avatarFileId,
        // Her primary city — or, when the list is filtered by a city she serves, that one.
        cityId: q.city && e.serviceCityIds.includes(q.city) ? q.city : e.serviceCityId,
        cityIds: e.serviceCityIds,
        rating: rating(e.ratingSum, e.ratingCount),
        ratingCount: e.ratingCount,
        completedCount: e.completedCount,
        startingPriceHalalas: e.services.length ? Math.min(...e.services.map(servicePrice)) : null,
      })),
    };
  }

  async profile(id: string, category?: string) {
    const expert = await this.prisma.expertProfile.findFirst({
      where: visibleExpert(id),
      select: {
        userId: true,
        displayName: true,
        bio: true,
        experience: true,
        avatarFileId: true,
        socialUrl: true,
        serviceCityId: true,
        serviceCityIds: true,
        ratingSum: true,
        ratingCount: true,
        completedCount: true,
        services: {
          where: bookableService(category),
          orderBy: SERVICE_ORDER,
          select: {
            id: true,
            categoryId: true,
            typeId: true,
            name: true,
            durationMinutes: true,
            priceHalalas: true,
            discountHalalas: true,
            priceFrom: true,
            optionsTitle: true,
            options: { where: liveOptions(), orderBy: { sortOrder: 'asc' }, select: { id: true, label: true, description: true, priceHalalas: true } },
            photos: { where: PUBLIC_PHOTO, orderBy: { sortOrder: 'asc' }, select: { fileId: true } },
          },
        },
      },
    });
    if (!expert) throw notFound('expert_not_found', 'الخبيرة غير موجودة');

    const [breakdown, servicePhotoCount, portfolio] = await Promise.all([
      this.prisma.review.groupBy({ by: ['rating'], where: { expertId: id, hidden: false }, _count: { _all: true } }),
      this.prisma.servicePhoto.count({ where: { ...PUBLIC_PHOTO, service: { expertId: id, deletedAt: null } } }),
      // معرض الأعمال — her approved portfolio uploads, newest first.
      this.prisma.storedFile.findMany({ where: { ...PUBLIC_PORTFOLIO, ownerId: id }, orderBy: { createdAt: 'desc' }, take: 100, select: { id: true } }),
    ]);
    const { userId, ratingSum, services, ...rest } = expert;
    return {
      id: userId,
      ...rest,
      rating: rating(ratingSum, expert.ratingCount),
      // index 0 = 5★ … 4 = 1★ (matches the app's ratingBreakdown)
      ratingBreakdown: [5, 4, 3, 2, 1].map((r) => breakdown.find((b) => b.rating === r)?._count._all ?? 0),
      portfolioCount: servicePhotoCount + portfolio.length,
      // Approved معرض الأعمال photos (service photos come per service in services[].photoFileIds).
      portfolioFileIds: portfolio.map((f) => f.id),
      services: services.map(({ photos, ...s }) => ({ ...s, photoFileIds: photos.map((p) => p.fileId) })),
    };
  }

  async reviews(id: string, q: Pagination) {
    const expert = await this.prisma.expertProfile.findFirst({ where: visibleExpert(id), select: { userId: true } });
    if (!expert) throw notFound('expert_not_found', 'الخبيرة غير موجودة');
    const where: Prisma.ReviewWhereInput = { expertId: id, hidden: false };
    const [total, rows] = await Promise.all([
      this.prisma.review.count({ where }),
      this.prisma.review.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        ...paginate(q),
        select: {
          id: true,
          rating: true,
          text: true,
          createdAt: true,
          item: { select: { serviceName: true, categoryId: true } },
          customer: { select: { firstName: true, lastName: true } },
        },
      }),
    ]);
    return {
      total,
      page: q.page,
      pageSize: q.pageSize,
      items: rows.map((r) => ({
        id: r.id,
        rating: r.rating,
        text: r.text,
        createdAt: r.createdAt,
        service: r.item.serviceName,
        categoryId: r.item.categoryId,
        // Privacy: first name + last-name initial only.
        author: [r.customer.firstName ?? 'عميلة', r.customer.lastName ? `${r.customer.lastName[0]}.` : ''].join(' ').trim(),
      })),
    };
  }

  /**
   * Free start times for a service on a date (Riyadh time), for 1 + `companions` people (each one adds the service
   * duration). A start is offered when it is one of her weekly hours and every service hour after it is free — it may run
   * past her hours (user, 2026-12-17: many companions), not past midnight, her time off or another booking — and the travel hour(s)
   * after it are free too. Times other customers are holding (10-minute cart holds) are taken too, except `holdId` —
   * her own hold when she changes that service's time. Holds / bookings re-check under the per-expert lock.
   */
  async availability(id: string, date: string, serviceId: string, companions = 0, holdId?: string) {
    let dayStart: Date;
    try {
      dayStart = riyadhToUtc(date, '00:00');
    } catch {
      throw badRequest('invalid_date', 'تاريخ غير صحيح');
    }
    const cal = await this.calendar(id, serviceId, companions, dayStart, dayStart, holdId);
    return { date, slots: cal.slotsOn(date) };
  }

  /**
   * Days with at least one free start time between `from` and `to` (Riyadh dates) — the booking calendar shows only
   * these. Without `to`: up to the last bookable day (`horizon`, platform «الحجز المسبق حتى», 1–365 days), so the
   * calendar never hides a day the booking rules allow. The app can then tell "fully booked this month" apart.
   */
  async availableDays(id: string, serviceId: string, from: string, to: string | undefined, companions = 0, holdId?: string) {
    let first: Date;
    let last: Date;
    try {
      first = riyadhToUtc(from, '00:00');
      last = to ? riyadhToUtc(to, '00:00') : new Date(first.getTime() + MAX_RANGE_DAYS * DAY_MS);
    } catch {
      throw badRequest('invalid_date', 'تاريخ غير صحيح');
    }
    if (last < first) throw badRequest('invalid_range', 'نطاق التاريخ غير صحيح');
    if (last.getTime() - first.getTime() > MAX_RANGE_DAYS * DAY_MS) throw badRequest('range_too_long', 'النطاق طويل جداً');
    const settings = await this.settings.get();
    const horizonEnd = new Date(riyadhToUtc(utcToRiyadh(new Date()).date, '00:00').getTime() + settings.maxAdvanceDays * DAY_MS);
    if (last > horizonEnd) last = horizonEnd; // nothing is bookable after it — don't load a year of locks for nothing
    if (last < first) return { from, to: to ?? from, days: [] as string[], horizon: utcToRiyadh(horizonEnd).date };
    const cal = await this.calendar(id, serviceId, companions, first, last, holdId);
    const days: string[] = [];
    for (let t = Math.max(first.getTime(), cal.today.getTime()); t <= Math.min(last.getTime(), cal.horizon.getTime()); t += DAY_MS) {
      const day = utcToRiyadh(new Date(t)).date;
      if (cal.slotsOn(day).length) days.push(day);
    }
    return { from, to: utcToRiyadh(last).date, days, horizon: utcToRiyadh(cal.horizon).date };
  }

  /** Loads everything needed to compute free times for days in [first, last] with one query per table. */
  private async calendar(id: string, serviceId: string, companions: number, first: Date, last: Date, holdId?: string) {
    const service = await this.prisma.expertService.findFirst({
      where: { id: serviceId, expertId: id, ...bookableService(), expert: visibleExpert() },
      select: { durationMinutes: true },
    });
    if (!service) throw notFound('service_not_found', 'الخدمة غير متاحة');

    const settings = await this.settings.get();
    const now = new Date();
    const today = riyadhToUtc(utcToRiyadh(now).date, '00:00');
    const horizon = new Date(today.getTime() + settings.maxAdvanceDays * DAY_MS);
    // + travel window: the last service of a day may need travel time just after midnight.
    const windowEnd = new Date(last.getTime() + DAY_MS + TRAVEL_BUFFER_HOURS * 3_600_000);
    const [template, offs, locks, holds] = await Promise.all([
      this.prisma.availability.findMany({ where: { expertId: id }, select: { weekday: true, slot: true } }),
      // Her days / hours off (إجازات) in the range — no start time and no service hour may fall in them.
      this.prisma.expertTimeOff.findMany({
        where: { expertId: id, date: { gte: utcToRiyadh(first).date, lte: utcToRiyadh(last).date } },
        select: { date: true, fromSlot: true, toSlot: true },
      }),
      this.prisma.slotLock.findMany({ where: { expertId: id, startsAt: { gte: first, lt: windowEnd } }, select: { startsAt: true } }),
      this.prisma.slotHold.findMany({
        where: {
          expertId: id,
          expiresAt: { gt: now },
          startsAt: { gte: new Date(first.getTime() - DAY_MS), lt: windowEnd },
          ...(holdId ? { id: { not: holdId } } : {}),
        },
        select: { hours: true, travel: true },
      }),
    ]);
    const byWeekday = new Map<number, Set<string>>();
    for (const t of template) byWeekday.set(t.weekday, (byWeekday.get(t.weekday) ?? new Set()).add(t.slot));
    const locked = new Set([...locks.map((l) => l.startsAt.getTime()), ...holds.flatMap((h) => [...h.hours, ...h.travel].map((d) => d.getTime()))]);
    const earliest = now.getTime() + settings.minLeadHours * 3_600_000;
    const minutes = service.durationMinutes * (1 + companions);

    const slotsOn = (date: string): string[] => {
      const dayStart = riyadhToUtc(date, '00:00');
      if (dayStart < today || dayStart > horizon) return [];
      const available = byWeekday.get(utcToRiyadh(dayStart).weekday);
      if (!available?.size) return [];
      return [...available].sort().filter((slot) => {
        const start = riyadhToUtc(date, slot);
        if (start.getTime() < earliest) return false;
        const fits = coveredHours(start, minutes).every((h) => {
          const local = utcToRiyadh(h);
          return local.date === date && !inTimeOff(offs, date, local.slot) && !locked.has(h.getTime());
        });
        return fits && travelHours(start, minutes).every((h) => !locked.has(h.getTime()));
      });
    };
    return { slotsOn, today, horizon };
  }
}
