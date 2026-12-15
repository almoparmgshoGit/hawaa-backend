import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';

import { assertBannerLink, assertCities, assertWhatsappTarget, deepLink, riyadhDayDate } from '../banners/banner-rules.js';
import { AuditService } from '../common/audit.service.js';
import { type AdminPrincipal, AdminApi, ClientInfo, CurrentAdmin, RequirePermissions } from '../common/auth-context.js';
import { badRequest, notFound } from '../common/errors.js';
import { slug, text, uuid } from '../common/schemas.js';
import { BannerAudience } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { assertAdminImage } from './catalog.admin.controller.js';

const isoDate = z.iso.datetime({ offset: true }).transform((s) => new Date(s));

const bannerBase = z.strictObject({
  audience: z.enum(BannerAudience).optional(),
  title: text(80),
  subtitle: text(120).nullable().optional(),
  ctaLabel: text(30).nullable().optional(),
  badge: text(12).nullable().optional(),
  imageFileId: uuid.nullable().optional(),
  link: deepLink.nullable().optional(),
  whatsappPhone: z.string().regex(/^05\d{8}$/, 'رقم سعودي يبدأ بـ 05').nullable().optional(),
  whatsappMessage: z.string().trim().max(1000).nullable().optional(),
  startsAt: isoDate.nullable().optional(),
  endsAt: isoDate.nullable().optional(),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
  active: z.boolean().optional(),
  /** Empty = every city. */
  cityIds: z.array(slug).max(30).optional(),
});
const datesValid = (b: { startsAt?: Date | null; endsAt?: Date | null }) => !b.startsAt || !b.endsAt || b.startsAt < b.endsAt;
const bannerCreate = bannerBase.refine(datesValid, { message: 'endsAt must be after startsAt', path: ['endsAt'] });
const bannerUpdate = bannerBase.partial().refine(datesValid, { message: 'endsAt must be after startsAt', path: ['endsAt'] });
const bannerOrder = z.strictObject({ ids: z.array(uuid).min(1).max(100) });

const BANNER_SELECT = {
  id: true,
  audience: true,
  title: true,
  subtitle: true,
  ctaLabel: true,
  badge: true,
  imageFileId: true,
  link: true,
  whatsappPhone: true,
  whatsappMessage: true,
  startsAt: true,
  endsAt: true,
  sortOrder: true,
  active: true,
  cityIds: true,
  createdAt: true,
  updatedAt: true,
} as const;

/** Days shown in a banner's performance chart. */
const CHART_DAYS = 30;
const DAY_MS = 86_400_000;
const dayKey = (d: Date) => d.toISOString().slice(0, 10);

/** Fields an edit changed (for the audit log). */
function changedFields(before: Record<string, unknown>, patch: Record<string, unknown>) {
  const norm = (v: unknown) => (v instanceof Date ? v.toISOString() : JSON.stringify(v ?? null));
  return Object.keys(patch).filter((k) => patch[k] !== undefined && norm(before[k]) !== norm(patch[k]));
}

@AdminApi()
@RequirePermissions('CONTENT')
@Controller('admin/banners')
export class AdminBannersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Every banner with its all-time and last-7-days views / clicks. */
  @Get()
  async list() {
    const since = new Date(riyadhDayDate(new Date()).getTime() - 6 * DAY_MS);
    const [banners, total, week] = await Promise.all([
      this.prisma.banner.findMany({ orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }], select: BANNER_SELECT }),
      this.prisma.bannerDailyStat.groupBy({ by: ['bannerId'], _sum: { views: true, clicks: true } }),
      this.prisma.bannerDailyStat.groupBy({ by: ['bannerId'], where: { day: { gte: since } }, _sum: { views: true, clicks: true } }),
    ]);
    const sums = (rows: typeof total, id: string) => {
      const r = rows.find((x) => x.bannerId === id)?._sum;
      return { views: r?.views ?? 0, clicks: r?.clicks ?? 0 };
    };
    return banners.map((b) => ({ ...b, stats: { total: sums(total, b.id), week: sums(week, b.id) } }));
  }

  /** Options for the banner form: where a banner can link to and which cities it can target. Declared before ':id'. */
  @Get('targets')
  async targets() {
    const [categories, experts, cities] = await Promise.all([
      this.prisma.category.findMany({ orderBy: { sortOrder: 'asc' }, select: { id: true, nameAr: true, active: true } }),
      this.prisma.expertProfile.findMany({
        where: { status: { not: 'SUSPENDED' } },
        orderBy: { displayName: 'asc' },
        take: 500,
        select: { userId: true, displayName: true, serviceCityId: true },
      }),
      this.prisma.city.findMany({ orderBy: [{ sortOrder: 'asc' }, { nameAr: 'asc' }], select: { id: true, nameAr: true, enabled: true } }),
    ]);
    return { categories, experts: experts.map((e) => ({ id: e.userId, name: e.displayName, cityId: e.serviceCityId })), cities };
  }

  /** One banner: the daily chart (last 30 Riyadh days, zero-filled) and its change history. */
  @Get(':id')
  async detail(@Param('id', { schema: uuid }) id: string) {
    const banner = await this.prisma.banner.findUnique({ where: { id }, select: BANNER_SELECT });
    if (!banner) throw notFound();
    const today = riyadhDayDate(new Date());
    const from = new Date(today.getTime() - (CHART_DAYS - 1) * DAY_MS);
    const [rows, total, history] = await Promise.all([
      this.prisma.bannerDailyStat.findMany({ where: { bannerId: id, day: { gte: from } }, select: { day: true, views: true, clicks: true } }),
      this.prisma.bannerDailyStat.aggregate({ where: { bannerId: id }, _sum: { views: true, clicks: true } }),
      this.prisma.auditLog.findMany({
        where: { area: 'banners', targetType: 'banner', targetId: id },
        orderBy: { createdAt: 'desc' },
        take: 30,
        select: { id: true, action: true, meta: true, createdAt: true, admin: { select: { name: true } } },
      }),
    ]);
    const byDay = new Map(rows.map((r) => [dayKey(r.day), r]));
    const daily = Array.from({ length: CHART_DAYS }, (_, i) => {
      const day = dayKey(new Date(from.getTime() + i * DAY_MS));
      const r = byDay.get(day);
      return { day, views: r?.views ?? 0, clicks: r?.clicks ?? 0 };
    });
    return {
      ...banner,
      stats: { total: { views: total._sum.views ?? 0, clicks: total._sum.clicks ?? 0 }, daily },
      history: history.map((h) => ({ id: h.id, action: h.action, meta: h.meta, createdAt: h.createdAt, adminName: h.admin?.name ?? null })),
    };
  }

  @Post()
  create(@Body({ schema: bannerCreate }) body: z.infer<typeof bannerCreate>, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    return this.prisma.$transaction(async (tx) => {
      await assertAdminImage(tx, body.imageFileId);
      await assertBannerLink(tx, body.audience ?? 'CUSTOMER', body.link);
      if (body.link === 'hawaa://whatsapp') await assertWhatsappTarget(tx, body.whatsappPhone);
      await assertCities(tx, body.cityIds);
      // New banners go to the end of the carousel unless a position is given.
      const last = await tx.banner.aggregate({ _max: { sortOrder: true } });
      const data = { ...body, cityIds: body.cityIds ? [...new Set(body.cityIds)] : undefined, sortOrder: body.sortOrder ?? (last._max.sortOrder ?? -1) + 1 };
      const banner = await tx.banner.create({ data, select: BANNER_SELECT });
      await this.audit.log(admin, { action: 'banner_created', area: 'banners', targetType: 'banner', targetId: banner.id, meta: { title: banner.title }, ip: client.ip }, tx);
      return banner;
    });
  }

  // Declared before ':id' so "order" is never parsed as an id.
  @Patch('order')
  reorder(@Body({ schema: bannerOrder }) body: z.infer<typeof bannerOrder>, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    const ids = [...new Set(body.ids)];
    return this.prisma.$transaction(async (tx) => {
      const found = await tx.banner.count({ where: { id: { in: ids } } });
      if (found !== ids.length) throw notFound();
      for (const [i, id] of ids.entries()) await tx.banner.update({ where: { id }, data: { sortOrder: i } });
      await this.audit.log(admin, { action: 'banners_reordered', area: 'banners', ip: client.ip }, tx);
      return { ok: true };
    });
  }

  @Patch(':id')
  update(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: bannerUpdate }) body: z.infer<typeof bannerUpdate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const current = await tx.banner.findUnique({ where: { id }, select: BANNER_SELECT });
      if (!current) throw notFound();
      const startsAt = body.startsAt === undefined ? current.startsAt : body.startsAt;
      const endsAt = body.endsAt === undefined ? current.endsAt : body.endsAt;
      if (startsAt && endsAt && startsAt >= endsAt) throw badRequest('invalid_dates', 'تاريخ الانتهاء يجب أن يكون بعد البداية');
      await assertAdminImage(tx, body.imageFileId);
      // Re-check the link whenever it or the target app changes (a customer link can't stay on an expert banner).
      if (body.link !== undefined || body.audience !== undefined) {
        await assertBannerLink(tx, body.audience ?? current.audience, body.link === undefined ? current.link : body.link);
      }
      const nextLink = body.link === undefined ? current.link : body.link;
      if (nextLink === 'hawaa://whatsapp' && (body.link !== undefined || body.whatsappPhone !== undefined)) {
        await assertWhatsappTarget(tx, body.whatsappPhone === undefined ? current.whatsappPhone : body.whatsappPhone);
      }
      await assertCities(tx, body.cityIds);
      const data = { ...body, cityIds: body.cityIds ? [...new Set(body.cityIds)] : undefined };
      const banner = await tx.banner.update({ where: { id }, data, select: BANNER_SELECT });
      const fields = changedFields(current, data);
      if (fields.length) {
        const action = fields.length === 1 && fields[0] === 'active' ? (banner.active ? 'banner_shown' : 'banner_hidden') : 'banner_updated';
        await this.audit.log(admin, { action, area: 'banners', targetType: 'banner', targetId: id, meta: { fields }, ip: client.ip }, tx);
      }
      return banner;
    });
  }

  /** Copies a banner (hidden, placed right after the original) — for seasonal variants. Stats aren't copied. */
  @Post(':id/duplicate')
  duplicate(@Param('id', { schema: uuid }) id: string, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    return this.prisma.$transaction(async (tx) => {
      const src = await tx.banner.findUnique({ where: { id }, select: BANNER_SELECT });
      if (!src) throw notFound();
      await tx.banner.updateMany({ where: { sortOrder: { gt: src.sortOrder } }, data: { sortOrder: { increment: 1 } } });
      const { id: _id, createdAt: _c, updatedAt: _u, ...rest } = src;
      const title = `${src.title} (نسخة)`.slice(0, 80);
      const copy = await tx.banner.create({ data: { ...rest, title, active: false, sortOrder: src.sortOrder + 1 }, select: BANNER_SELECT });
      await this.audit.log(admin, { action: 'banner_duplicated', area: 'banners', targetType: 'banner', targetId: copy.id, meta: { from: id }, ip: client.ip }, tx);
      return copy;
    });
  }

  @Delete(':id')
  @RequirePermissions('DELETE_DATA')
  @HttpCode(204)
  async remove(@Param('id', { schema: uuid }) id: string, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    await this.prisma.$transaction(async (tx) => {
      const gone = await tx.banner.findUnique({ where: { id }, select: { title: true } });
      const res = await tx.banner.deleteMany({ where: { id } });
      if (res.count !== 1 || !gone) throw notFound();
      await this.audit.log(admin, { action: 'banner_deleted', area: 'banners', targetType: 'banner', targetId: id, meta: { title: gone.title }, ip: client.ip }, tx);
    });
  }
}
