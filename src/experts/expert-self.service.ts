import { Injectable } from '@nestjs/common';

import { encrypt } from '../common/crypto.js';
import { badRequest, conflict, forbidden, notFound } from '../common/errors.js';
import { riyadhToUtc, utcToRiyadh } from '../common/time.js';
import type { ExpertStatus } from '../generated/prisma/enums.js';
import { FilesService } from '../files/files.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PHOTO_REVIEW_SELECT, syncServicePhotos } from './service-photos.js';
import { variantPricing, touchesPrice, writeServiceOptions } from './service-pricing.js';
import { liveOptions, resolveCatalogService, SERVICE_ORDER } from './service-types.js';
import { describeExemptions } from './exemptions.js';
import { cityFields } from './expert-fields.js';
import { SettingsService } from '../settings/settings.service.js';

export type ServiceOptionInput = { label: string; description?: string; priceHalalas: number };
export type ServiceInput = {
  /** The admin-defined service she offers — its category, تصنيف and name are copied from it. */
  catalogServiceId: string;
  durationMinutes: number;
  priceHalalas: number;
  discountHalalas?: number | null;
  priceFrom?: boolean;
  optionsTitle?: string | null;
  active?: boolean;
  options?: ServiceOptionInput[];
  /** One price per active variant of the category (أصناف القسم) — required there, refused elsewhere. */
  variantPrices?: { variantId: string; priceHalalas: number }[];
  photoFileIds?: string[];
};

export type TimeOffInput = { date: string; from?: string; to?: string; note?: string };
const TIME_OFF_SELECT = { id: true, date: true, fromSlot: true, toSlot: true, note: true } as const;
/** Upcoming time-offs she can have at once. */
const MAX_TIME_OFF = 60;

export type ProfileInput = {
  displayName?: string;
  bio?: string | null;
  experience?: string | null;
  serviceCityId?: string;
  serviceCityIds?: string[];
  avatarFileId?: string | null;
  socialUrl?: string | null;
  status?: Extract<ExpertStatus, 'ACTIVE' | 'UNAVAILABLE'>;
};

const SERVICE_SELECT = {
  id: true,
  categoryId: true,
  typeId: true,
  catalogServiceId: true,
  name: true,
  durationMinutes: true,
  priceHalalas: true,
  discountHalalas: true,
  priceFrom: true,
  optionsTitle: true,
  active: true,
  blockedAt: true,
  blockReason: true,
  createdAt: true,
  // Prices of variants an admin switched off are kept but not shown.
  options: {
    where: liveOptions(),
    orderBy: { sortOrder: 'asc' },
    select: { id: true, label: true, description: true, priceHalalas: true, variantId: true },
  },
  photos: { orderBy: { sortOrder: 'asc' }, select: PHOTO_REVIEW_SELECT },
} as const;

/** The logged-in expert's own data. Every query is scoped by expertId = caller (BOLA/IDOR). */
@Injectable()
export class ExpertSelfService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly files: FilesService,
    private readonly settings: SettingsService,
  ) {}

  private async profileOrThrow(expertId: string) {
    const p = await this.prisma.expertProfile.findUnique({ where: { userId: expertId }, select: { userId: true, status: true } });
    if (!p) throw notFound('expert_profile_missing', 'ملف الخبيرة غير موجود');
    return p;
  }

  async getProfile(expertId: string) {
    const p = await this.prisma.expertProfile.findUnique({
      where: { userId: expertId },
      select: {
        displayName: true,
        bio: true,
        experience: true,
        status: true,
        serviceCityId: true,
        serviceCityIds: true,
        avatarFileId: true,
        socialUrl: true,
        ratingSum: true,
        ratingCount: true,
        completedCount: true,
        warnings: true,
        payoutBankName: true,
        payoutIbanLast4: true,
      },
    });
    if (!p) throw notFound('expert_profile_missing', 'ملف الخبيرة غير موجود');
    const { ratingSum, ...rest } = p;
    return { ...rest, rating: p.ratingCount ? Math.round((ratingSum / p.ratingCount) * 10) / 10 : null };
  }

  async updateProfile(expertId: string, input: ProfileInput) {
    const current = await this.profileOrThrow(expertId);
    // One city (older app builds) or the list → both columns, the primary first.
    const { serviceCityId, serviceCityIds, ...rest } = input;
    const cities = serviceCityIds ?? (serviceCityId ? [serviceCityId] : undefined);
    const body = { ...rest, ...(cities ? cityFields(cities) : {}) };
    // Suspension is an admin decision: a suspended expert can't change her own status (Privilege Escalation).
    if (body.status && current.status === 'SUSPENDED') throw forbidden('expert_suspended', 'الحساب موقوف من الإدارة');
    if (body.serviceCityIds) {
      const found = await this.prisma.city.count({ where: { id: { in: body.serviceCityIds }, enabled: true } });
      if (found !== body.serviceCityIds.length) throw badRequest('invalid_city', 'المدينة غير متاحة');
    }
    if (body.avatarFileId) await this.files.assertOwnedFile(body.avatarFileId, expertId, ['AVATAR']);
    // Conditional update: the status can't flip to ACTIVE if an admin suspended her in between.
    const res = await this.prisma.expertProfile.updateMany({
      where: { userId: expertId, ...(body.status ? { status: { not: 'SUSPENDED' } } : {}) },
      data: body,
    });
    if (res.count !== 1) throw forbidden('expert_suspended', 'الحساب موقوف من الإدارة');
    return this.getProfile(expertId);
  }

  listServices(expertId: string) {
    return this.prisma.expertService
      .findMany({ where: { expertId, deletedAt: null }, orderBy: SERVICE_ORDER, select: SERVICE_SELECT })
      .then((rows) => rows.map(flattenPhotos));
  }

  /**
   * Category (active, admin-defined) + تصنيف → the derived name and typeId. Done only when the body names a category
   * or a type (a price-only edit leaves them as they are). She can't offer the same type / name twice in a category.
   * `current` = the stored values when editing.
   */
  private async validateService(expertId: string, body: Partial<ServiceInput>, current?: { id: string }) {
    if (body.photoFileIds?.length) await this.files.assertOwnedFiles(body.photoFileIds, expertId, ['SERVICE_PHOTO']);
    if (body.catalogServiceId === undefined) return undefined;
    const resolved = await resolveCatalogService(this.prisma, body.catalogServiceId);
    const dup = await this.prisma.expertService.count({
      where: { expertId, catalogServiceId: resolved.catalogServiceId, deletedAt: null, ...(current ? { id: { not: current.id } } : {}) },
    });
    if (dup) throw conflict('service_exists', 'لديكِ هذه الخدمة بالفعل — عدّليها من قائمة خدماتك');
    return resolved;
  }

  async createService(expertId: string, body: ServiceInput) {
    await this.profileOrThrow(expertId);
    const resolved = (await this.validateService(expertId, body))!;
    const variant = await variantPricing(this.prisma, resolved.categoryId, body.variantPrices, true);
    if (!variant) checkDiscount(body.priceHalalas, body.discountHalalas);
    const { options = [], photoFileIds = [], variantPrices: _variantPrices, catalogServiceId: _catalogServiceId, ...fields } = body;
    const created = await this.prisma.expertService.create({
      data: {
        ...fields,
        ...variant?.fields,
        ...resolved,
        expertId,
        options: { create: variant?.options ?? options.map((o, i) => ({ ...o, sortOrder: i })) },
        photos: { create: [...new Set(photoFileIds)].map((fileId, i) => ({ fileId, sortOrder: i })) },
      },
      select: SERVICE_SELECT,
    });
    return flattenPhotos(created);
  }

  async updateService(expertId: string, id: string, body: Partial<ServiceInput>) {
    const existing = await this.prisma.expertService.findFirst({
      where: { id, expertId, deletedAt: null },
      select: { categoryId: true, priceHalalas: true, discountHalalas: true, blockedAt: true },
    });
    if (!existing) throw notFound('service_not_found', 'الخدمة غير موجودة');
    // Another catalog service moves / renames it (category, تصنيف and name come from it).
    const resolved = await this.validateService(expertId, body, { id });
    // An admin hid it: she may fix the content, but only an admin can bring it back.
    if (existing.blockedAt && body.active === true) throw forbidden('service_blocked', 'هذه الخدمة موقوفة من الإدارة، تواصلي مع الدعم');
    const categoryId = resolved?.categoryId ?? existing.categoryId;
    const moved = categoryId !== existing.categoryId;
    const variant = await variantPricing(this.prisma, categoryId, body.variantPrices, moved || touchesPrice(body));
    if (!variant) {
      checkDiscount(
        body.priceHalalas ?? existing.priceHalalas,
        body.discountHalalas === undefined ? existing.discountHalalas : body.discountHalalas,
      );
    }

    const { options, photoFileIds, variantPrices: _variantPrices, catalogServiceId: _catalogServiceId, ...fields } = body;
    const updated = await this.prisma.$transaction(async (tx) => {
      const cleared = await writeServiceOptions(tx, id, { variant, options, moved });
      if (photoFileIds) {
        await syncServicePhotos(tx, id, photoFileIds);
      }
      // Conditional on "not blocked" when switching on, so an admin block landing in between wins.
      const res = await tx.expertService.updateMany({
        where: { id, expertId, deletedAt: null, ...(fields.active === true ? { blockedAt: null } : {}) },
        data: { ...fields, ...cleared, ...variant?.fields, ...resolved },
      });
      if (res.count !== 1) throw forbidden('service_blocked', 'هذه الخدمة موقوفة من الإدارة، تواصلي مع الدعم');
      return tx.expertService.findUniqueOrThrow({ where: { id }, select: SERVICE_SELECT });
    });
    return flattenPhotos(updated);
  }

  /** Soft delete: past bookings keep their snapshot; the service disappears from the app. */
  async deleteService(expertId: string, id: string) {
    const res = await this.prisma.expertService.updateMany({
      where: { id, expertId, deletedAt: null },
      data: { deletedAt: new Date(), active: false },
    });
    if (res.count !== 1) throw notFound('service_not_found', 'الخدمة غير موجودة');
  }

  async getAvailability(expertId: string) {
    const rows = await this.prisma.availability.findMany({ where: { expertId }, orderBy: [{ weekday: 'asc' }, { slot: 'asc' }] });
    const days: Record<number, string[]> = {};
    for (const r of rows) (days[r.weekday] ??= []).push(r.slot);
    return { days };
  }

  async setAvailability(expertId: string, days: Partial<Record<string, string[]>>) {
    await this.profileOrThrow(expertId);
    const data = Object.entries(days).flatMap(([weekday, slots]) =>
      [...new Set(slots ?? [])].map((slot) => ({ expertId, weekday: Number(weekday), slot })),
    );
    await this.prisma.$transaction([
      this.prisma.availability.deleteMany({ where: { expertId } }),
      this.prisma.availability.createMany({ data }),
    ]);
    return this.getAvailability(expertId);
  }

  /**
   * Her commission: the platform rate, her exemptions (current one first) and her debt. Only she and the admins see
   * this — never customers.
   */
  async commission(expertId: string) {
    const p = await this.prisma.expertProfile.findUnique({ where: { userId: expertId }, select: { commissionDebtHalalas: true } });
    if (!p) throw notFound('expert_profile_missing', 'ملف الخبيرة غير موجود');
    const [settings, exemptions] = await Promise.all([this.settings.get(), describeExemptions(this.prisma, expertId)]);
    const live = exemptions.filter((e) => e.state === 'active' || e.state === 'queued').reverse(); // current first
    return {
      platformCommissionPct: settings.commissionPct,
      /** What her new bookings are charged now. */
      commissionPct: live[0]?.state === 'active' ? 0 : settings.commissionPct,
      exemptions: live.map(({ note: _n, revokedAt: _r, ...e }) => e),
      debtHalalas: p.commissionDebtHalalas,
    };
  }

  // ── إجازات / استثناءات ──────────────────────────────────

  /** Her upcoming days / hours off (today onwards), each with how many of her bookings already fall inside it. */
  async listTimeOff(expertId: string) {
    const today = utcToRiyadh(new Date()).date;
    const rows = await this.prisma.expertTimeOff.findMany({
      where: { expertId, date: { gte: today } },
      orderBy: [{ date: 'asc' }, { fromSlot: 'asc' }],
      select: TIME_OFF_SELECT,
    });
    return Promise.all(rows.map(async (r) => ({ ...r, bookings: await this.bookingsDuring(expertId, r) })));
  }

  async addTimeOff(expertId: string, body: TimeOffInput) {
    await this.profileOrThrow(expertId);
    const today = utcToRiyadh(new Date()).date;
    if (body.date < today) throw badRequest('past_date', 'لا يمكن إضافة إجازة في تاريخ مضى');
    const upcoming = await this.prisma.expertTimeOff.count({ where: { expertId, date: { gte: today } } });
    if (upcoming >= MAX_TIME_OFF) throw conflict('too_many_time_off', `يمكنك إضافة ${MAX_TIME_OFF} إجازة قادمة كحد أقصى`);
    const row = await this.prisma.expertTimeOff.create({
      data: { expertId, date: body.date, fromSlot: body.from ?? null, toSlot: body.to ?? null, note: body.note ?? null },
      select: TIME_OFF_SELECT,
    });
    return { ...row, bookings: await this.bookingsDuring(expertId, row) };
  }

  async deleteTimeOff(expertId: string, id: string) {
    const res = await this.prisma.expertTimeOff.deleteMany({ where: { id, expertId } });
    if (res.count !== 1) throw notFound('time_off_not_found', 'الإجازة غير موجودة');
  }

  /** Her live bookings starting inside a time-off — they're kept; the app tells her so she can arrange them. */
  private bookingsDuring(expertId: string, o: { date: string; fromSlot: string | null; toSlot: string | null }) {
    const start = riyadhToUtc(o.date, o.fromSlot ?? '00:00');
    const end = o.toSlot ? riyadhToUtc(o.date, o.toSlot) : new Date(riyadhToUtc(o.date, '00:00').getTime() + 86_400_000);
    return this.prisma.bookingItem.count({
      where: {
        expertId,
        status: 'ACTIVE',
        declinedAt: null,
        startsAt: { gte: start, lt: end },
        booking: { status: { in: ['PENDING_PAYMENT', 'UPCOMING', 'IN_PROGRESS'] } },
      },
    });
  }

  async listPortfolio(expertId: string) {
    await this.profileOrThrow(expertId);
    const files = await this.files.listOwned(expertId, 'PORTFOLIO');
    // status: PENDING «بانتظار المراجعة» / REJECTED «مرفوضة» (+ reason) / APPROVED (visible to customers).
    return files.map(({ reviewStatus, ...f }) => ({ ...f, status: reviewStatus ?? 'APPROVED' }));
  }

  async deletePortfolio(expertId: string, fileId: string) {
    await this.profileOrThrow(expertId);
    await this.files.deleteOwned(fileId, expertId, 'PORTFOLIO');
  }

  async getPayout(expertId: string) {
    const p = await this.prisma.expertProfile.findUnique({
      where: { userId: expertId },
      select: { payoutMethod: true, payoutBankName: true, payoutIbanLast4: true, payoutPhone: true },
    });
    if (!p) throw notFound('expert_profile_missing', 'ملف الخبيرة غير موجود');
    return { method: p.payoutMethod, bankName: p.payoutBankName, ibanLast4: p.payoutIbanLast4, phone: p.payoutPhone };
  }

  /** Dues paid to her STC Pay (mobile number). Her saved bank account stays, in case she switches back. */
  async setPayoutStcPay(expertId: string, phone: string) {
    await this.profileOrThrow(expertId);
    await this.prisma.expertProfile.update({ where: { userId: expertId }, data: { payoutMethod: 'STC_PAY', payoutPhone: phone } });
    return this.getPayout(expertId);
  }

  /** The full IBAN is stored encrypted and is never returned by the API (Excessive Data Exposure). */
  async setPayout(expertId: string, bankName: string, iban: string) {
    await this.profileOrThrow(expertId);
    await this.prisma.expertProfile.update({
      where: { userId: expertId },
      data: { payoutMethod: 'BANK', payoutBankName: bankName, payoutIbanEnc: encrypt(iban), payoutIbanLast4: iban.slice(-4) },
    });
    return this.getPayout(expertId);
  }
}

function checkDiscount(price: number, discount: number | null | undefined) {
  if (discount != null && discount >= price) throw badRequest('invalid_discount', 'سعر الخصم يجب أن يكون أقل من السعر');
}

function flattenPhotos<T extends { photos: { fileId: string; status: string; rejectReason: string | null }[] }>({ photos, ...s }: T) {
  // photoReview: which of her photos customers see (APPROVED), which wait for the admin, and why one was rejected.
  return { ...s, photoFileIds: photos.map((p) => p.fileId), photoReview: photos };
}
