import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, UploadedFile, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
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
import { halalas, longText, paginate, pagination, searchText, slug, socialUrl, text, uuid } from '../common/schemas.js';
import { DURATIONS } from '../experts/experts.controller.js';
import { cityFields, experienceYears, serviceCityIds } from '../experts/expert-fields.js';
import { ExpertStatus, JoinStatus } from '../generated/prisma/enums.js';
import { JOIN_FIELDS } from '../join/join-fields.js';
import { joinIntroSchema, readJoinIntro, type JoinIntro } from '../join/join-intro.js';
import { SettingsService } from '../settings/settings.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { FilesService, type UploadedBlob } from '../files/files.service.js';
import { uploadOne } from '../files/files.controller.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PHOTO_REVIEW_SELECT, syncServicePhotos } from '../experts/service-photos.js';
import { liveOptions, resolveCatalogService, SERVICE_ORDER } from '../experts/service-types.js';
import { touchesPrice, variantPricing, writeServiceOptions, type VariantPricing } from '../experts/service-pricing.js';
import { grantNewExpertOffers } from '../experts/exemptions.js';
import { riyadhToUtc, utcToRiyadh } from '../common/time.js';

const listExpertsQuery = pagination.extend({
  status: z.enum(ExpertStatus).optional(),
  city: slug.optional(),
  category: slug.optional(),
  q: searchText,
});
const statusBody = z.strictObject({ status: z.enum(ExpertStatus), reason: text(300).optional() });
const reasonBody = z.strictObject({ reason: text(300) });
/** Internal admin note on an expert (never shown to her). */
const noteBody = z.strictObject({ text: text(500, 2) });
/** What an admin may correct on an expert's page (her phone, wallet and payout account stay hers). */
const adminProfileBody = z
  .strictObject({
    displayName: text(60).optional(),
    bio: longText(500).nullable().optional(),
    experience: experienceYears.nullable().optional(),
    serviceCityIds: serviceCityIds.optional(),
    socialUrl: socialUrl.nullable().optional(),
    /** Her profile photo (uploaded with POST /admin/files/avatar). The expert app can't change it. */
    avatarFileId: uuid.nullable().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');

/** Same rules as the expert app (experts.controller serviceFields). */
const optionBody = z.strictObject({ label: text(40), description: text(80).optional(), priceHalalas: halalas() });
const adminServiceFields = {
  /** The admin-defined service (its category, تصنيف and name are copied; another one moves / renames it). */
  catalogServiceId: uuid,
  durationMinutes: z.number().int().refine((m) => DURATIONS.includes(m), 'unsupported duration'),
  priceHalalas: halalas(),
  discountHalalas: halalas().nullable().optional(),
  /** "يبدأ من" on the price. */
  priceFrom: z.boolean().optional(),
  optionsTitle: text(40).nullable().optional(),
  /** Free-form priced options — replaces the list (categories with أصناف use variantPrices instead). */
  options: z.array(optionBody).max(6).optional(),
  /** أسعار الأصناف — required when the category has variants: one price per active variant (same rules as the app). */
  variantPrices: z.array(z.strictObject({ variantId: uuid, priceHalalas: halalas() })).max(10).optional(),
  /** Her SERVICE_PHOTO files, in order — replaces the list. */
  photoFileIds: z.array(uuid).max(10).optional(),
  /** Her on/off switch (an admin block is separate: PATCH …/block). */
  active: z.boolean().optional(),
};
const adminServiceCreate = z.strictObject(adminServiceFields);
const adminServiceUpdate = z
  .strictObject(adminServiceFields)
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');

const ADMIN_SERVICE_SELECT = {
  id: true,
  name: true,
  categoryId: true,
  typeId: true,
  catalogServiceId: true,
  durationMinutes: true,
  priceHalalas: true,
  discountHalalas: true,
  priceFrom: true,
  optionsTitle: true,
  active: true,
  blockedAt: true,
  blockReason: true,
  options: { where: liveOptions(), orderBy: { sortOrder: 'asc' }, select: { label: true, description: true, priceHalalas: true, variantId: true } },
  photos: { orderBy: { sortOrder: 'asc' }, select: PHOTO_REVIEW_SELECT },
} as const;

const blockBody = z.discriminatedUnion('blocked', [
  z.strictObject({ blocked: z.literal(true), reason: text(300) }),
  z.strictObject({ blocked: z.literal(false) }),
]);

@AdminApi()
@RequirePermissions('EXPERTS')
@Controller('admin/experts')
export class AdminExpertsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly tokens: TokensService,
    private readonly files: FilesService,
    private readonly notifications: NotificationsService,
  ) {}

  @Get()
  async list(@Query({ schema: listExpertsQuery }) q: z.infer<typeof listExpertsQuery>) {
    const where = {
      status: q.status,
      ...(q.city ? { serviceCityIds: { has: q.city } } : {}),
      ...(q.category ? { services: { some: { categoryId: q.category, deletedAt: null } } } : {}),
      ...(q.q
        ? {
            OR: [
              { displayName: { contains: q.q, mode: 'insensitive' as const } },
              { user: { phone: { contains: q.q } } },
            ],
          }
        : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.expertProfile.findMany({
        where,
        ...paginate(q),
        orderBy: { createdAt: 'desc' },
        select: {
          userId: true,
          displayName: true,
          status: true,
          serviceCityId: true,
          serviceCityIds: true,
          avatarFileId: true,
          ratingSum: true,
          ratingCount: true,
          completedCount: true,
          warnings: true,
          createdAt: true,
          user: { select: { phone: true, walletBalance: true } },
          services: { where: { deletedAt: null, active: true }, distinct: ['categoryId'], select: { categoryId: true } },
        },
      }),
      this.prisma.expertProfile.count({ where }),
    ]);
    const ids = items.map((i) => i.userId);
    const [bookings, earnings] = await Promise.all([
      this.prisma.bookingItem.groupBy({ by: ['expertId'], where: { expertId: { in: ids } }, _count: { _all: true } }),
      this.prisma.walletTxn.groupBy({ by: ['userId'], where: { userId: { in: ids }, kind: 'BOOKING_EARNING' }, _sum: { amountHalalas: true } }),
    ]);
    return {
      items: items.map(({ user, ratingSum, ratingCount, services, ...e }) => ({
        ...e,
        id: e.userId,
        phone: user.phone,
        rating: ratingCount ? Math.round((ratingSum / ratingCount) * 10) / 10 : null,
        ratingCount,
        categories: services.map((x) => x.categoryId),
        bookingsCount: bookings.find((b) => b.expertId === e.userId)?._count._all ?? 0,
        earningsHalalas: earnings.find((x) => x.userId === e.userId)?._sum.amountHalalas ?? 0,
        balanceHalalas: user.walletBalance,
      })),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
  }

  /** CSV export of the current filter (max 5,000). Phone numbers leave the system → audit-logged. */
  @Get('export')
  @RequirePermissions('EXPORT_DATA')
  async export(
    @Query({ schema: listExpertsQuery.omit({ page: true, pageSize: true }) }) q: Omit<z.infer<typeof listExpertsQuery>, 'page' | 'pageSize'>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    const all = await this.list({ ...q, page: 1, pageSize: 5000 } as z.infer<typeof listExpertsQuery>);
    await this.audit.log(admin, { action: 'experts_exported', area: 'experts', meta: { count: all.items.length, filters: q }, ip: client.ip });
    return all.items;
  }

  /** Every category (switched-off ones flagged) — for adding/moving one of her services. Before ':id'. */
  @Get('categories')
  async categories() {
    const rows = await this.prisma.category.findMany({ orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], select: { id: true, nameAr: true, active: true } });
    return rows.map((c) => ({ id: c.id, name: c.nameAr, active: c.active }));
  }

  @Get(':id')
  async get(@Param('id', { schema: uuid }) id: string) {
    const expert = await this.prisma.expertProfile.findUnique({
      where: { userId: id },
      select: {
        userId: true,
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
        createdAt: true,
        user: { select: { phone: true, firstName: true, lastName: true, walletBalance: true, status: true } },
        services: {
          where: { deletedAt: null },
          orderBy: SERVICE_ORDER,
          select: {
            id: true,
            name: true,
            typeId: true,
            catalogServiceId: true,
            categoryId: true,
            durationMinutes: true,
            priceHalalas: true,
            discountHalalas: true,
            active: true,
            blockedAt: true,
            blockReason: true,
            priceFrom: true,
            optionsTitle: true,
            options: { where: liveOptions(), orderBy: { sortOrder: 'asc' }, select: { label: true, description: true, priceHalalas: true, variantId: true } },
            photos: { orderBy: { sortOrder: 'asc' }, select: PHOTO_REVIEW_SELECT },
          },
        },
        bookingItems: {
          orderBy: { startsAt: 'desc' },
          take: 20,
          select: {
            id: true,
            serviceName: true,
            priceHalalas: true,
            startsAt: true,
            status: true,
            booking: { select: { id: true, number: true, status: true, cityId: true, customer: { select: { firstName: true, lastName: true } } } },
          },
        },
      },
    });
    if (!expert) throw notFound();
    const [cancelled, upcoming, total, earnings, portfolio, notes, photos] = await Promise.all([
      this.prisma.bookingItem.count({ where: { expertId: id, status: 'CANCELLED' } }),
      this.prisma.bookingItem.count({ where: { expertId: id, status: 'ACTIVE', startsAt: { gt: new Date() } } }),
      this.prisma.bookingItem.count({ where: { expertId: id } }),
      this.prisma.walletTxn.aggregate({ where: { userId: id, kind: 'BOOKING_EARNING' }, _sum: { amountHalalas: true } }),
      this.prisma.storedFile.count({ where: { ownerId: id, kind: { in: ['PORTFOLIO', 'SERVICE_PHOTO'] } } }),
      this.prisma.expertNote.findMany({
        where: { expertId: id },
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: { id: true, kind: true, text: true, adminId: true, createdAt: true },
      }),
      // معرض الأعمال — her portfolio uploads (any review status), newest first.
      this.prisma.storedFile.findMany({
        where: { ownerId: id, kind: 'PORTFOLIO' },
        orderBy: { createdAt: 'desc' },
        take: 60,
        select: { id: true, createdAt: true, reviewStatus: true, rejectReason: true },
      }),
    ]);
    const authorIds = [...new Set(notes.map((n) => n.adminId).filter((x): x is string => !!x))];
    const authors = authorIds.length ? await this.prisma.adminUser.findMany({ where: { id: { in: authorIds } }, select: { id: true, name: true } }) : [];
    const { ratingSum, ratingCount, ...rest } = expert;
    return {
      ...rest,
      id: expert.userId,
      rating: ratingCount ? Math.round((ratingSum / ratingCount) * 10) / 10 : null,
      ratingCount,
      stats: { completed: expert.completedCount, cancelled, upcoming, total },
      earningsHalalas: earnings._sum.amountHalalas ?? 0,
      portfolioCount: portfolio,
      portfolio: photos.map((f) => ({ fileId: f.id, createdAt: f.createdAt, status: f.reviewStatus ?? 'APPROVED', rejectReason: f.rejectReason })),
      notes: notes.map(({ adminId, ...n }) => ({ ...n, by: authors.find((a) => a.id === adminId)?.name ?? null })),
    };
  }

  @Patch(':id/status')
  @RequirePermissions('BLOCK_ACCOUNTS')
  async setStatus(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: statusBody }) body: z.infer<typeof statusBody>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const prev = await tx.expertProfile.findUnique({ where: { userId: id }, select: { status: true } });
      if (!prev) throw notFound();
      const next = await tx.expertProfile.update({ where: { userId: id }, data: { status: body.status }, select: { userId: true, status: true } });
      // Re-activated by hand → her ban penalties (عقوبة حظر) are over too.
      if (prev.status === 'SUSPENDED' && body.status !== 'SUSPENDED') {
        await tx.expertPenalty.updateMany({ where: { expertId: id, kind: 'BAN', status: 'ACTIVE' }, data: { status: 'LIFTED', endedAt: new Date(), liftedById: admin.id } });
      }
      await this.audit.log(
        admin,
        { action: 'expert_status', area: 'experts', targetType: 'expert', targetId: id, meta: { from: prev.status, to: body.status, reason: body.reason ?? null }, ip: client.ip },
        tx,
      );
      return next;
    });
    if (body.status === 'SUSPENDED') await this.tokens.revokeAll('user', id, 'suspended');
    this.notifications.expertStatusChanged(id, body.status, body.reason);
    return updated;
  }

  /** Correct her page data (name customers see, bio, experience, service city, social link). Audited with old → new. */
  @Patch(':id/profile')
  updateProfile(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: adminProfileBody }) input: z.infer<typeof adminProfileBody>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const prev = await tx.expertProfile.findUnique({
        where: { userId: id },
        select: { displayName: true, bio: true, experience: true, serviceCityIds: true, socialUrl: true, avatarFileId: true },
      });
      if (!prev) throw notFound();
      // Only a public profile photo an admin uploaded (or one she uploaded herself earlier).
      if (input.avatarFileId) {
        const ok = await tx.storedFile.count({
          where: { id: input.avatarFileId, kind: 'AVATAR', isPublic: true, OR: [{ adminId: { not: null } }, { ownerId: id }] },
        });
        if (!ok) throw notFound('file_not_found', 'الملف غير موجود');
      }
      const { serviceCityIds: cities, ...body } = input;
      const cityData = cities ? cityFields(cities) : undefined;
      if (cityData && (await tx.city.count({ where: { id: { in: cityData.serviceCityIds } } })) !== cityData.serviceCityIds.length) {
        throw badRequest('invalid_city', 'المدينة غير موجودة');
      }
      const next = await tx.expertProfile.update({
        where: { userId: id },
        data: { ...body, ...cityData },
        select: { userId: true, displayName: true, bio: true, experience: true, serviceCityId: true, serviceCityIds: true, socialUrl: true, avatarFileId: true },
      });
      const changes = Object.fromEntries(
        (Object.keys(input) as (keyof typeof input)[]).map((k) => [k, { from: prev[k] ?? null, to: next[k] ?? null }]),
      );
      await this.audit.log(admin, { action: 'expert_updated', area: 'experts', targetType: 'expert', targetId: id, meta: changes, ip: client.ip }, tx);
      return next;
    }).then((next) => {
      this.notifications.expertChangedByAdmin(id, 'profile');
      return next;
    });
  }

  // ── Her services: full management by an admin (all audited, old → new where it applies) ──────────

  /**
   * Category (admins may use a switched-off one) + تصنيف → derived name / typeId; no second service of the same type
   * (or, without types, the same name) in it.
   */
  private async checkService(tx: Prisma.TransactionClient, expertId: string, catalogServiceId: string, exceptId?: string) {
    const resolved = await resolveCatalogService(tx, catalogServiceId, { anyCategory: true });
    const dup = await tx.expertService.count({
      where: { expertId, catalogServiceId: resolved.catalogServiceId, deletedAt: null, ...(exceptId ? { id: { not: exceptId } } : {}) },
    });
    if (dup) throw conflict('service_exists', 'لدى الخبيرة هذه الخدمة بالفعل في هذا القسم');
    return resolved;
  }

  /**
   * Replaces options (variant prices or free-form) / photos when given (photos must be HER service photos — see
   * POST :id/service-photos). Returns extra fields to store when the options are cleared by a category move.
   */
  private async writeDetails(
    tx: Prisma.TransactionClient,
    expertId: string,
    serviceId: string,
    body: { options?: z.infer<typeof optionBody>[]; photoFileIds?: string[]; variant?: VariantPricing; moved?: boolean },
    adminId: string,
  ) {
    const cleared = await writeServiceOptions(tx, serviceId, { variant: body.variant, options: body.options, moved: !!body.moved });
    if (body.photoFileIds) {
      const ids = [...new Set(body.photoFileIds)];
      const owned = await tx.storedFile.count({ where: { id: { in: ids }, ownerId: expertId, kind: 'SERVICE_PHOTO' } });
      if (owned !== ids.length) throw badRequest('invalid_file', 'إحدى الصور غير صالحة');
      // Photos an admin adds are approved by that admin; existing ones keep their review status.
      await syncServicePhotos(tx, serviceId, ids, adminId);
    }
    return cleared;
  }

  /** Add a service on her behalf (picked from the catalog; she can edit it from her app like her own). */
  @Post(':id/services')
  createService(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: adminServiceCreate }) body: z.infer<typeof adminServiceCreate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      if (!(await tx.expertProfile.count({ where: { userId: id } }))) throw notFound();
      const resolved = await this.checkService(tx, id, body.catalogServiceId);
      const variant = await variantPricing(tx, resolved.categoryId, body.variantPrices, true);
      if (!variant && body.discountHalalas != null && body.discountHalalas >= body.priceHalalas) throw badRequest('invalid_discount', 'سعر الخصم يجب أن يكون أقل من السعر');
      const { options, photoFileIds, variantPrices: _variantPrices, catalogServiceId: _catalogServiceId, ...fields } = body;
      const created = await tx.expertService.create({ data: { ...fields, ...variant?.fields, ...resolved, expertId: id }, select: { id: true } });
      await this.writeDetails(tx, id, created.id, { variant, options: options ?? [], photoFileIds: photoFileIds ?? [] }, admin.id);
      await this.audit.log(
        admin,
        { action: 'service_created_by_admin', area: 'experts', targetType: 'expert_service', targetId: created.id, meta: { expertId: id, name: resolved.name }, ip: client.ip },
        tx,
      );
      return tx.expertService.findUniqueOrThrow({ where: { id: created.id }, select: ADMIN_SERVICE_SELECT });
    }).then((svc) => {
      this.notifications.expertChangedByAdmin(id, 'service_created', { service: svc.name });
      return svc;
    });
  }

  /** Edit anything on one of her services: catalog entry (moves category), duration, prices, options, photos, on/off. */
  @Patch(':id/services/:serviceId')
  updateService(
    @Param('id', { schema: uuid }) id: string,
    @Param('serviceId', { schema: uuid }) serviceId: string,
    @Body({ schema: adminServiceUpdate }) body: z.infer<typeof adminServiceUpdate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const prev = await tx.expertService.findFirst({
        where: { id: serviceId, expertId: id, deletedAt: null }, // must be HER service
        select: ADMIN_SERVICE_SELECT,
      });
      if (!prev) throw notFound();
      const resolved = body.catalogServiceId !== undefined ? await this.checkService(tx, id, body.catalogServiceId, serviceId) : undefined;
      const categoryId = resolved?.categoryId ?? prev.categoryId;
      const moved = categoryId !== prev.categoryId;
      // أصناف القسم: a move or a price edit there must come with every variant's price.
      const variant = await variantPricing(tx, categoryId, body.variantPrices, moved || touchesPrice(body));
      const price = body.priceHalalas ?? prev.priceHalalas;
      const discount = body.discountHalalas === undefined ? prev.discountHalalas : body.discountHalalas;
      // Checked on the final values (e.g. a lower price must come with a lower sale price, or discountHalalas: null).
      if (!variant && discount != null && discount >= price) throw badRequest('invalid_discount', 'سعر الخصم يجب أن يكون أقل من السعر');
      const { options, photoFileIds, variantPrices: _variantPrices, catalogServiceId: _catalogServiceId, ...fields } = body;
      const cleared = await this.writeDetails(tx, id, serviceId, { variant, moved, options: variant ? undefined : options, photoFileIds }, admin.id);
      await tx.expertService.update({ where: { id: serviceId }, data: { ...fields, ...cleared, ...variant?.fields, ...resolved } });
      const next = await tx.expertService.findUniqueOrThrow({ where: { id: serviceId }, select: ADMIN_SERVICE_SELECT });
      const summarize = (k: keyof typeof body, v: unknown) =>
        k === 'options' || k === 'variantPrices' || k === 'photoFileIds' ? (v as unknown[]).length : (v ?? null);
      const changes = Object.fromEntries(
        (Object.keys(body) as (keyof typeof body)[]).map((k) => {
          const from = k === 'options' || k === 'variantPrices' ? prev.options : k === 'photoFileIds' ? prev.photos : (prev as Record<string, unknown>)[k];
          const to = k === 'options' || k === 'variantPrices' ? next.options : k === 'photoFileIds' ? next.photos : (next as Record<string, unknown>)[k];
          return [k, { from: summarize(k, from), to: summarize(k, to) }];
        }),
      );
      await this.audit.log(
        admin,
        { action: 'service_updated', area: 'experts', targetType: 'expert_service', targetId: serviceId, meta: { expertId: id, ...changes }, ip: client.ip },
        tx,
      );
      return next;
    }).then((next) => {
      this.notifications.expertChangedByAdmin(id, 'service_updated', { service: next.name });
      return next;
    });
  }

  /** Remove one of her services (soft delete: past bookings keep their snapshot; customers can't see/book it). */
  @Delete(':id/services/:serviceId')
  @RequirePermissions('DELETE_DATA')
  @HttpCode(204)
  async deleteService(
    @Param('id', { schema: uuid }) id: string,
    @Param('serviceId', { schema: uuid }) serviceId: string,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    await this.prisma.$transaction(async (tx) => {
      const svc = await tx.expertService.findFirst({ where: { id: serviceId, expertId: id, deletedAt: null }, select: { name: true } });
      if (!svc) throw notFound();
      await tx.expertService.update({ where: { id: serviceId }, data: { deletedAt: new Date(), active: false } });
      await this.audit.log(
        admin,
        { action: 'service_deleted_by_admin', area: 'experts', targetType: 'expert_service', targetId: serviceId, meta: { expertId: id, name: svc.name }, ip: client.ip },
        tx,
      );
      return svc.name;
    }).then((name) => this.notifications.expertChangedByAdmin(id, 'service_deleted', { service: name }));
  }

  /** Upload a service photo FOR her (stored as her SERVICE_PHOTO, so it can be attached to her services). */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post(':id/service-photos')
  @UseInterceptors(uploadOne)
  async uploadServicePhoto(
    @Param('id', { schema: uuid }) id: string,
    @UploadedFile() file: UploadedBlob | undefined,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    if (!(await this.prisma.expertProfile.count({ where: { userId: id } }))) throw notFound();
    const stored = await this.files.store(file, 'SERVICE_PHOTO', { ownerId: id });
    await this.audit.log(admin, { action: 'service_photo_uploaded', area: 'experts', targetType: 'file', targetId: stored.id, meta: { expertId: id }, ip: client.ip });
    return stored;
  }

  /**
   * Hide (or restore) one of her services — e.g. misleading name/photos — without suspending her.
   * Blocked services disappear from the app and can't be booked; the expert can edit them but not switch them on.
   */
  @Patch(':id/services/:serviceId/block')
  async blockService(
    @Param('id', { schema: uuid }) id: string,
    @Param('serviceId', { schema: uuid }) serviceId: string,
    @Body({ schema: blockBody }) body: z.infer<typeof blockBody>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const res = await tx.expertService.updateMany({
        where: { id: serviceId, expertId: id, deletedAt: null }, // the service must belong to THIS expert
        data: body.blocked
          ? { blockedAt: new Date(), blockReason: body.reason, blockedById: admin.id }
          : { blockedAt: null, blockReason: null, blockedById: null },
      });
      if (res.count !== 1) throw notFound();
      await this.audit.log(
        admin,
        {
          action: body.blocked ? 'service_blocked' : 'service_unblocked',
          area: 'experts',
          targetType: 'expert_service',
          targetId: serviceId,
          meta: { expertId: id, ...(body.blocked ? { reason: body.reason } : {}) },
          ip: client.ip,
        },
        tx,
      );
      return tx.expertService.findUniqueOrThrow({
        where: { id: serviceId },
        select: { id: true, name: true, active: true, blockedAt: true, blockReason: true },
      });
    }).then(({ name, ...svc }) => {
      this.notifications.expertChangedByAdmin(id, body.blocked ? 'service_blocked' : 'service_unblocked', {
        service: name,
        reason: body.blocked ? body.reason : undefined,
      });
      return svc;
    });
  }

  @Post(':id/warn')
  @HttpCode(200)
  async warn(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: reasonBody }) body: z.infer<typeof reasonBody>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const res = await tx.expertProfile.updateMany({ where: { userId: id }, data: { warnings: { increment: 1 } } });
      if (res.count !== 1) throw notFound();
      await tx.expertNote.create({ data: { expertId: id, kind: 'WARNING', text: body.reason, adminId: admin.id } });
      await this.audit.log(admin, { action: 'expert_warned', area: 'experts', targetType: 'expert', targetId: id, meta: { reason: body.reason }, ip: client.ip }, tx);
      return tx.expertProfile.findUniqueOrThrow({ where: { userId: id }, select: { userId: true, warnings: true } });
    }).then((r) => {
      this.notifications.expertWarned(id, body.reason);
      return r;
    });
  }

  /** ملاحظة داخلية — visible to admins only; audit-logged. */
  @Post(':id/notes')
  async addNote(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: noteBody }) body: z.infer<typeof noteBody>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const exists = await tx.expertProfile.count({ where: { userId: id } });
      if (!exists) throw notFound();
      const note = await tx.expertNote.create({
        data: { expertId: id, kind: 'NOTE', text: body.text, adminId: admin.id },
        select: { id: true, kind: true, text: true, createdAt: true },
      });
      await this.audit.log(admin, { action: 'expert_note_added', area: 'experts', targetType: 'expert', targetId: id, meta: { noteId: note.id }, ip: client.ip }, tx);
      return note;
    });
  }

  /** Notes can be removed; warnings stay on record (they count toward her warnings). */
  @Delete(':id/notes/:noteId')
  @RequirePermissions('DELETE_DATA')
  @HttpCode(204)
  async deleteNote(
    @Param('id', { schema: uuid }) id: string,
    @Param('noteId', { schema: uuid }) noteId: string,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    await this.prisma.$transaction(async (tx) => {
      const res = await tx.expertNote.deleteMany({ where: { id: noteId, expertId: id, kind: 'NOTE' } });
      if (res.count !== 1) throw notFound();
      await this.audit.log(admin, { action: 'expert_note_deleted', area: 'experts', targetType: 'expert', targetId: id, meta: { noteId }, ip: client.ip }, tx);
    });
  }
}

const listJoinQuery = pagination.extend({ status: z.enum(JoinStatus).optional(), q: searchText });
/** Rejecting needs a reason; the note is optional extra context shown to the applicant. */
const joinRejectBody = z.strictObject({ reason: text(120), note: text(500).optional() });
/** طلب تعديل — which field groups she must fix, and what's wrong (required so she knows what to do). */
const joinChangesBody = z.strictObject({
  fields: z.array(z.enum(JOIN_FIELDS)).min(1).max(JOIN_FIELDS.length),
  note: text(500, 3),
});
/** ملاحظة على الطلب — internal unless shared with the applicant. */
const joinNoteBody = z.strictObject({ text: longText(1000), shared: z.boolean().default(false) });
/** Decisions are allowed while the request is open: waiting for review or waiting for her corrections. */
const OPEN: JoinStatus[] = ['PENDING', 'CHANGES_REQUESTED'];

@AdminApi()
@RequirePermissions('JOIN_REQUESTS')
@Controller('admin/join-requests')
export class AdminJoinRequestsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
  ) {}

  /** «انضمي كخبيرة» intro content as the app shows it (the defaults until first saved). */
  @Get('intro')
  async intro() {
    return readJoinIntro((await this.settings.get()).joinIntro);
  }

  @Patch('intro')
  async updateIntro(@Body({ schema: joinIntroSchema }) body: JoinIntro, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    await this.prisma.$transaction(async (tx) => {
      await tx.platformSettings.upsert({ where: { id: 1 }, update: { joinIntro: body }, create: { id: 1, joinIntro: body } });
      await this.audit.log(admin, { action: 'join_intro_updated', area: 'join', meta: body, ip: client.ip }, tx);
    });
    this.settings.invalidate();
    return body;
  }

  /** KPI cards, tab counts and the latest decisions. */
  @Get('stats')
  async stats() {
    const now = utcToRiyadh(new Date()).date.slice(0, 7);
    const monthFrom = riyadhToUtc(`${now}-01`, '00:00');
    const [byStatus, approvedThisMonth, review, recent] = await Promise.all([
      this.prisma.joinRequest.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.joinRequest.count({ where: { status: 'APPROVED', decidedAt: { gte: monthFrom } } }),
      // Average hours from submission to decision (parameter-free aggregate).
      this.prisma.$queryRaw<{ hours: number | null }[]>`
        SELECT AVG(EXTRACT(EPOCH FROM ("decidedAt" - "createdAt")) / 3600)::float AS hours
        FROM "JoinRequest" WHERE "decidedAt" IS NOT NULL`,
      this.prisma.joinRequest.findMany({
        where: { decidedAt: { not: null } },
        orderBy: { decidedAt: 'desc' },
        take: 4,
        select: { id: true, status: true, pageName: true, decidedAt: true, rejectReason: true, decidedById: true },
      }),
    ]);
    const deciders = await this.prisma.adminUser.findMany({
      where: { id: { in: recent.map((r) => r.decidedById).filter((x): x is string => !!x) } },
      select: { id: true, name: true },
    });
    const c = Object.fromEntries(byStatus.map((b) => [b.status, b._count._all])) as Record<string, number>;
    return {
      pending: c.PENDING ?? 0,
      changesRequested: c.CHANGES_REQUESTED ?? 0,
      approved: c.APPROVED ?? 0,
      rejected: c.REJECTED ?? 0,
      approvedThisMonth,
      avgReviewHours: review[0]?.hours == null ? null : Math.round(review[0].hours),
      recent: recent.map((r) => ({ ...r, decidedBy: deciders.find((d) => d.id === r.decidedById)?.name ?? null })),
    };
  }

  @Get()
  async list(@Query({ schema: listJoinQuery }) q: z.infer<typeof listJoinQuery>) {
    const where = {
      status: q.status,
      ...(q.q
        ? {
            OR: [
              { pageName: { contains: q.q, mode: 'insensitive' as const } },
              { user: { firstName: { contains: q.q, mode: 'insensitive' as const } } },
              { user: { phone: { contains: q.q.replace(/^0/, '') } } },
            ],
          }
        : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.joinRequest.findMany({
        where,
        ...paginate(q),
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          status: true,
          pageName: true,
          cityId: true,
          serviceCityId: true,
          serviceCityIds: true,
          experience: true,
          categories: true,
          createdAt: true,
          decidedAt: true,
          rejectReason: true,
          socialUrl: true,
          revision: true,
          resubmittedAt: true,
          user: { select: { phone: true, firstName: true, lastName: true } },
        },
      }),
      this.prisma.joinRequest.count({ where }),
    ]);
    return { items, total, page: q.page, pageSize: q.pageSize };
  }

  /** CSV export (max 5,000). Applicants' phone numbers leave the system → audit-logged. */
  @Get('export')
  @RequirePermissions('EXPORT_DATA')
  async export(
    @Query({ schema: z.object({ status: z.enum(JoinStatus).optional(), q: searchText }) }) q: { status?: JoinStatus; q?: string },
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    const all = await this.list({ ...q, page: 1, pageSize: 5000 } as z.infer<typeof listJoinQuery>);
    const deciders = await this.prisma.adminUser.findMany({ select: { id: true, name: true } });
    const decided = await this.prisma.joinRequest.findMany({
      where: { id: { in: all.items.map((i) => i.id) } },
      select: { id: true, decidedById: true },
    });
    await this.audit.log(admin, { action: 'join_requests_exported', area: 'join', meta: { count: all.items.length, filters: q }, ip: client.ip });
    return all.items.map((i) => ({
      ...i,
      decidedBy: deciders.find((d) => d.id === decided.find((x) => x.id === i.id)?.decidedById)?.name ?? null,
    }));
  }

  @Get(':id')
  async get(@Param('id', { schema: uuid }) id: string) {
    const req = await this.prisma.joinRequest.findUnique({
      where: { id },
      select: {
        id: true,
        userId: true,
        status: true,
        cityId: true,
        address: true,
        latitude: true,
        longitude: true,
        pageName: true,
        experience: true,
        categories: true,
        serviceCityId: true,
        serviceCityIds: true,
        socialUrl: true,
        socialUrl2: true,
        logoFileId: true,
        certificateFileId: true,
        rejectReason: true,
        rejectNote: true,
        changeFields: true,
        changeNote: true,
        changesRequestedAt: true,
        changesRequestedById: true,
        revision: true,
        resubmittedAt: true,
        decidedById: true,
        decidedAt: true,
        createdAt: true,
        user: { select: { phone: true, firstName: true, lastName: true, createdAt: true } },
        notes: { orderBy: { createdAt: 'asc' }, take: 200, select: { id: true, text: true, shared: true, adminId: true, createdAt: true } },
      },
    });
    if (!req) throw notFound();
    const ids = [...new Set([req.decidedById, req.changesRequestedById, ...req.notes.map((n) => n.adminId)].filter((x): x is string => !!x))];
    const admins = ids.length ? await this.prisma.adminUser.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : [];
    const nameOf = (id: string | null) => admins.find((a) => a.id === id)?.name ?? null;
    const { changesRequestedById, notes, ...rest } = req;
    // Uploaded files with their real type (sniffed at upload) → the dashboard previews images / PDFs and offers a download.
    const fileIds = [req.logoFileId, req.certificateFileId].filter((x): x is string => !!x);
    const files = fileIds.length
      ? await this.prisma.storedFile.findMany({ where: { id: { in: fileIds } }, select: { id: true, mime: true, size: true, createdAt: true } })
      : [];
    return {
      ...rest,
      files,
      decidedBy: nameOf(req.decidedById),
      changesRequestedBy: nameOf(changesRequestedById),
      notes: notes.map(({ adminId, ...n }) => ({ ...n, by: nameOf(adminId) })),
    };
  }

  /**
   * ملاحظة على الطلب. Internal (staff only) unless `shared` — then the applicant gets it as a notification and sees it
   * on her request in the app. Allowed in any status (e.g. a note after a decision for the record).
   */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post(':id/notes')
  async addNote(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: joinNoteBody }) body: z.infer<typeof joinNoteBody>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    const note = await this.prisma.$transaction(async (tx) => {
      const exists = await tx.joinRequest.count({ where: { id } });
      if (!exists) throw notFound();
      const n = await tx.joinRequestNote.create({
        data: { requestId: id, text: body.text, shared: body.shared, adminId: admin.id },
        select: { id: true, text: true, shared: true, createdAt: true },
      });
      await this.audit.log(
        admin,
        { action: 'join_note_added', area: 'join', targetType: 'join_request', targetId: id, meta: { noteId: n.id, shared: body.shared }, ip: client.ip },
        tx,
      );
      return n;
    });
    if (note.shared) this.notifications.joinNote(note.id);
    const me = await this.prisma.adminUser.findUnique({ where: { id: admin.id }, select: { name: true } });
    return { ...note, by: me?.name ?? null };
  }

  /**
   * حذف الطلب نهائياً (spam, duplicates, test data). Never an approved one — that applicant is already an expert and
   * the request is her record. Deleting an open request frees her to apply again. Uploaded files stay (they're hers).
   */
  @Delete(':id')
  @RequirePermissions('DELETE_DATA')
  @HttpCode(200)
  remove(@Param('id', { schema: uuid }) id: string, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    return this.prisma.$transaction(async (tx) => {
      const req = await tx.joinRequest.findUnique({ where: { id }, select: { status: true, userId: true, pageName: true } });
      if (!req) throw notFound();
      if (req.status === 'APPROVED') throw conflict('join_approved', 'لا يمكن حذف طلب مقبول — المتقدمة أصبحت خبيرة');
      const deleted = await tx.joinRequest.deleteMany({ where: { id, status: { not: 'APPROVED' } } });
      if (deleted.count !== 1) throw conflict('already_decided', 'تغيّرت حالة الطلب، حدّثي الصفحة');
      await this.audit.log(
        admin,
        { action: 'join_deleted', area: 'join', targetType: 'join_request', targetId: id, meta: { userId: req.userId, status: req.status, pageName: req.pageName }, ip: client.ip },
        tx,
      );
      return { id, deleted: true as const };
    });
  }

  @Post(':id/approve')
  @HttpCode(200)
  approve(@Param('id', { schema: uuid }) id: string, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    return this.prisma.$transaction(async (tx) => {
      const decided = await tx.joinRequest.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: 'APPROVED', pendingKey: null, decidedById: admin.id, decidedAt: new Date() },
      });
      if (decided.count !== 1) {
        const exists = await tx.joinRequest.count({ where: { id } });
        if (!exists) throw notFound();
        throw conflict('already_decided', 'تم اتخاذ قرار في هذا الطلب مسبقاً');
      }
      const req = await tx.joinRequest.findUniqueOrThrow({ where: { id } });
      await tx.user.update({ where: { id: req.userId }, data: { role: 'EXPERT' } });
      // Requests sent before multi-city have only serviceCityId.
      const cities = cityFields(req.serviceCityIds.length ? req.serviceCityIds : [req.serviceCityId]);
      await tx.expertProfile.upsert({
        where: { userId: req.userId },
        update: { displayName: req.pageName, experience: req.experience, ...cities, socialUrl: req.socialUrl },
        create: {
          userId: req.userId,
          displayName: req.pageName,
          experience: req.experience,
          ...cities,
          socialUrl: req.socialUrl,
          avatarFileId: req.logoFileId,
        },
      });
      // إعفاء الحسابات الجديدة: every active offer meant for new experts starts from today.
      await grantNewExpertOffers(tx, req.userId, admin.id);
      await this.audit.log(admin, { action: 'join_approved', area: 'join', targetType: 'join_request', targetId: id, meta: { userId: req.userId }, ip: client.ip }, tx);
      return { id, status: 'APPROVED' as const, expertId: req.userId };
        }).then((r) => {
      this.notifications.joinDecided(id);
      return r;
    });
  }

  @Post(':id/reject')
  @HttpCode(200)
  reject(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: joinRejectBody }) body: z.infer<typeof joinRejectBody>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const decided = await tx.joinRequest.updateMany({
        where: { id, status: { in: OPEN } },
        data: {
          status: 'REJECTED',
          pendingKey: null,
          rejectReason: body.reason,
          rejectNote: body.note ?? null,
          decidedById: admin.id,
          decidedAt: new Date(),
        },
      });
      if (decided.count !== 1) {
        const exists = await tx.joinRequest.count({ where: { id } });
        if (!exists) throw notFound();
        throw conflict('already_decided', 'تم اتخاذ قرار في هذا الطلب مسبقاً');
      }
      await this.audit.log(admin, { action: 'join_rejected', area: 'join', targetType: 'join_request', targetId: id, meta: { reason: body.reason, note: body.note }, ip: client.ip }, tx);
      return { id, status: 'REJECTED' as const };
        }).then((r) => {
      this.notifications.joinDecided(id);
      return r;
    });
  }

  /**
   * طلب تعديل: sends the request back to the applicant, who may change ONLY these field groups (the join
   * controller enforces it) and resubmit. Allowed only while waiting for review; the request stays open
   * (pendingKey kept), so she can't file a second application meanwhile.
   */
  @Post(':id/request-changes')
  @HttpCode(200)
  requestChanges(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: joinChangesBody }) body: z.infer<typeof joinChangesBody>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    const fields = [...new Set(body.fields)];
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.joinRequest.updateMany({
        where: { id, status: 'PENDING' },
        data: {
          status: 'CHANGES_REQUESTED',
          changeFields: fields,
          changeNote: body.note,
          changesRequestedAt: new Date(),
          changesRequestedById: admin.id,
        },
      });
      if (updated.count !== 1) {
        const exists = await tx.joinRequest.count({ where: { id } });
        if (!exists) throw notFound();
        throw conflict('already_decided', 'الطلب ليس بانتظار المراجعة');
      }
      await this.audit.log(
        admin,
        { action: 'join_changes_requested', area: 'join', targetType: 'join_request', targetId: id, meta: { fields, note: body.note }, ip: client.ip },
        tx,
      );
      return { id, status: 'CHANGES_REQUESTED' as const, changeFields: fields };
        }).then((r) => {
      this.notifications.joinDecided(id);
      return r;
    });
  }
}
