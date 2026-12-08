import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';

import { AuditService } from '../common/audit.service.js';
import { type AdminPrincipal, AdminApi, ClientInfo, CurrentAdmin, RequirePermissions } from '../common/auth-context.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { text, uuid } from '../common/schemas.js';
import { describeExemptions, grantExemption } from '../experts/exemptions.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';

const limitKind = z.enum(['ORDERS', 'DAYS', 'MONTHS']);
/** Up to 1000 orders / 3650 days / 120 months. */
const limit = z.strictObject({ limitKind, limitValue: z.number().int().min(1).max(3650) }).refine(
  (l) => (l.limitKind === 'ORDERS' ? l.limitValue <= 1000 : l.limitKind === 'MONTHS' ? l.limitValue <= 120 : true),
  'المدة طويلة جداً',
);

const offerCreate = z
  .strictObject({
    name: text(60, 2),
    limitKind,
    limitValue: z.number().int().min(1).max(3650),
    /** Every expert approved while it's active gets it automatically. */
    forNewExperts: z.boolean().default(false),
    active: z.boolean().default(true),
  })
  .refine((o) => limit.safeParse({ limitKind: o.limitKind, limitValue: o.limitValue }).success, 'المدة طويلة جداً');
const offerUpdate = z
  .strictObject({ name: text(60, 2).optional(), forNewExperts: z.boolean().optional(), active: z.boolean().optional() })
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');

/** Gift: one of the offers, or a custom length. */
const grantBody = z.union([
  z.strictObject({ offerId: uuid, note: text(200).optional() }),
  z.strictObject({ limitKind, limitValue: z.number().int().min(1).max(3650), note: text(200).optional() }),
]);

const OFFER_SELECT = { id: true, name: true, limitKind: true, limitValue: true, forNewExperts: true, active: true, createdAt: true, updatedAt: true } as const;

/**
 * عروض الإعفاء من العمولة — templates: "N orders / days / months without commission", optionally given to every
 * newly approved expert. Changing an offer never changes exemptions already given (they keep their own length).
 */
@AdminApi()
@RequirePermissions('COMMISSION')
@Controller('admin/commission-offers')
export class AdminCommissionOffersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  async list() {
    const [offers, grants] = await Promise.all([
      this.prisma.commissionExemptionOffer.findMany({ orderBy: { createdAt: 'desc' }, select: OFFER_SELECT }),
      this.prisma.expertExemption.groupBy({ by: ['offerId'], where: { offerId: { not: null } }, _count: { _all: true } }),
    ]);
    return offers.map((o) => ({ ...o, grantsCount: grants.find((g) => g.offerId === o.id)?._count._all ?? 0 }));
  }

  @Post()
  create(@Body({ schema: offerCreate }) body: z.infer<typeof offerCreate>, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    return this.prisma.$transaction(async (tx) => {
      const offer = await tx.commissionExemptionOffer.create({ data: { ...body, name: body.name.trim(), createdById: admin.id }, select: OFFER_SELECT });
      await this.audit.log(admin, { action: 'commission_offer_created', area: 'settings', targetType: 'commission_offer', targetId: offer.id, meta: body, ip: client.ip }, tx);
      return offer;
    });
  }

  /** Name, on/off, and whether new experts get it. Its length can't change (create another offer instead). */
  @Patch(':id')
  update(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: offerUpdate }) body: z.infer<typeof offerUpdate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const prev = await tx.commissionExemptionOffer.findUnique({ where: { id }, select: OFFER_SELECT });
      if (!prev) throw notFound();
      const offer = await tx.commissionExemptionOffer.update({ where: { id }, data: { ...body, ...(body.name ? { name: body.name.trim() } : {}) }, select: OFFER_SELECT });
      await this.audit.log(admin, { action: 'commission_offer_updated', area: 'settings', targetType: 'commission_offer', targetId: id, meta: { from: prev, to: offer }, ip: client.ip }, tx);
      return offer;
    });
  }

  /** Only an offer nobody got (otherwise switch it off — given exemptions keep running either way). */
  @Delete(':id')
  @RequirePermissions('DELETE_DATA')
  @HttpCode(204)
  async remove(@Param('id', { schema: uuid }) id: string, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    await this.prisma.$transaction(async (tx) => {
      const offer = await tx.commissionExemptionOffer.findUnique({ where: { id }, select: { name: true } });
      if (!offer) throw notFound();
      if (await tx.expertExemption.count({ where: { offerId: id } })) throw conflict('offer_in_use', 'حصلت خبيرات على هذا العرض — أوقفيه بدلاً من حذفه');
      await tx.commissionExemptionOffer.delete({ where: { id } });
      await this.audit.log(admin, { action: 'commission_offer_deleted', area: 'settings', targetType: 'commission_offer', targetId: id, meta: { name: offer.name }, ip: client.ip }, tx);
    });
  }
}

/** One expert's commission: platform rate, her exemptions (gift / revoke), and her commission debt. */
@AdminApi()
@RequirePermissions('EXPERTS')
@Controller('admin/experts/:id/exemptions')
export class AdminExpertExemptionsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  @Get()
  async list(@Param('id', { schema: uuid }) id: string) {
    const expert = await this.prisma.expertProfile.findUnique({ where: { userId: id }, select: { commissionDebtHalalas: true } });
    if (!expert) throw notFound();
    const [settings, exemptions, offers] = await Promise.all([
      this.settings.get(),
      describeExemptions(this.prisma, id),
      this.prisma.commissionExemptionOffer.findMany({ select: { id: true, name: true } }),
    ]);
    const names = new Map(offers.map((o) => [o.id, o.name]));
    return {
      platformCommissionPct: settings.commissionPct,
      debtHalalas: expert.commissionDebtHalalas,
      exemptions: exemptions.map((e) => ({ ...e, offerName: e.offerId ? (names.get(e.offerId) ?? null) : null })),
    };
  }

  /** Active offers to gift her (readable with the EXPERTS permission; managing offers needs SETTINGS). */
  @Get('offers')
  async giftOffers(@Param('id', { schema: uuid }) id: string) {
    if (!(await this.prisma.expertProfile.count({ where: { userId: id } }))) throw notFound();
    const [offers, grants] = await Promise.all([
      this.prisma.commissionExemptionOffer.findMany({ where: { active: true }, orderBy: { createdAt: 'desc' }, select: OFFER_SELECT }),
      this.prisma.expertExemption.groupBy({ by: ['offerId'], where: { offerId: { not: null } }, _count: { _all: true } }),
    ]);
    return offers.map((o) => ({ ...o, grantsCount: grants.find((g) => g.offerId === o.id)?._count._all ?? 0 }));
  }

  /** إهداء إعفاء — even if she had one before; it starts when her running one ends. */
  @Post()
  @RequirePermissions('COMMISSION_EXEMPT')
  grant(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: grantBody }) body: z.infer<typeof grantBody>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      if (!(await tx.expertProfile.count({ where: { userId: id } }))) throw notFound();
      // Same lock as her bookings: an "N orders" count and the queue can't change under us.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`slots:${id}`}))`;
      let length: { limitKind: 'ORDERS' | 'DAYS' | 'MONTHS'; limitValue: number; offerId: string | null };
      if ('offerId' in body) {
        const offer = await tx.commissionExemptionOffer.findUnique({ where: { id: body.offerId }, select: { limitKind: true, limitValue: true, active: true } });
        if (!offer || !offer.active) throw badRequest('offer_unavailable', 'العرض غير متاح');
        length = { limitKind: offer.limitKind, limitValue: offer.limitValue, offerId: body.offerId };
      } else {
        if (!limit.safeParse({ limitKind: body.limitKind, limitValue: body.limitValue }).success) throw badRequest('limit_too_long', 'المدة طويلة جداً');
        length = { limitKind: body.limitKind, limitValue: body.limitValue, offerId: null };
      }
      const created = await grantExemption(tx, { expertId: id, source: 'GIFT', ...length, note: body.note ?? null, grantedById: admin.id });
      await this.audit.log(
        admin,
        { action: 'commission_exemption_granted', area: 'experts', targetType: 'expert', targetId: id, meta: { exemptionId: created.id, ...length, note: body.note ?? null }, ip: client.ip },
        tx,
      );
      return { id: created.id };
    });
  }

  /** Ends it now (services already booked under it keep their 0%). */
  @Post(':exemptionId/revoke')
  @RequirePermissions('COMMISSION_EXEMPT')
  @HttpCode(200)
  revoke(
    @Param('id', { schema: uuid }) id: string,
    @Param('exemptionId', { schema: uuid }) exemptionId: string,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`slots:${id}`}))`;
      const res = await tx.expertExemption.updateMany({ where: { id: exemptionId, expertId: id, revokedAt: null }, data: { revokedAt: new Date(), revokedById: admin.id } });
      if (res.count !== 1) throw notFound();
      await this.audit.log(admin, { action: 'commission_exemption_revoked', area: 'experts', targetType: 'expert', targetId: id, meta: { exemptionId }, ip: client.ip }, tx);
      return { ok: true };
    });
  }
}
