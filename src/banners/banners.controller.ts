import { Body, Controller, Get, HttpCode, Module, Param, Post, Query, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';

import { type AuthedRequest, GuestApi } from '../common/auth-context.js';
import { notFound } from '../common/errors.js';
import { slug, uuid } from '../common/schemas.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { riyadhDayDate } from './banner-rules.js';
import { whatsappLink } from './banner-whatsapp.js';

const bannerQuery = z.strictObject({
  audience: z.enum(['CUSTOMER', 'EXPERT']).default('CUSTOMER'),
  /** The city she browses in — banners targeted at other cities are left out. */
  city: slug.optional(),
});

/**
 * Impressions and taps reported by the apps. Each id counts once per request (a client can't add 100 views in one
 * call) and the route is rate limited per IP; unknown or hidden banners are ignored.
 */
const bannerEvents = z
  .strictObject({
    views: z.array(uuid).max(20).default([]),
    clicks: z.array(uuid).max(10).default([]),
  })
  .refine((b) => b.views.length + b.clicks.length > 0, 'empty');

/** Public banner feed for the apps (no personal data) and its view/click tracking. */
@GuestApi()
@Controller('banners')
export class BannersController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  list(@Query({ schema: bannerQuery }) q: z.infer<typeof bannerQuery>) {
    const now = new Date();
    return this.prisma.banner.findMany({
      where: {
        active: true,
        audience: q.audience,
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
          ...(q.city ? [{ OR: [{ cityIds: { isEmpty: true } }, { cityIds: { has: q.city } }] }] : []),
        ],
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
      take: 20,
      select: { id: true, title: true, subtitle: true, ctaLabel: true, badge: true, imageFileId: true, link: true },
    });
  }

  /**
   * «واتساب» banner: the wa.me link with its message filled in for whoever taps it (expert / customer / guest).
   * Only her own data goes into it, and only into her own link.
   */
  @Get(':id/whatsapp')
  async whatsapp(@Param('id', { schema: uuid }) id: string, @Req() req: AuthedRequest) {
    const now = new Date();
    const banner = await this.prisma.banner.findFirst({
      where: {
        id,
        active: true,
        link: 'hawaa://whatsapp',
        AND: [{ OR: [{ startsAt: null }, { startsAt: { lte: now } }] }, { OR: [{ endsAt: null }, { endsAt: { gt: now } }] }],
      },
      select: { title: true, whatsappPhone: true, whatsappMessage: true },
    });
    if (!banner) throw notFound();
    const userId = req.principal?.kind === 'user' ? req.principal.id : null;
    const url = await whatsappLink(this.prisma, banner, userId);
    if (!url) throw notFound();
    return { url };
  }

  @Post('events')
  @HttpCode(204)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async events(@Body({ schema: bannerEvents }) body: z.infer<typeof bannerEvents>) {
    const views = new Set(body.views);
    const clicks = new Set(body.clicks);
    const ids = [...new Set([...views, ...clicks])];
    const day = riyadhDayDate(new Date());
    await this.prisma.$executeRaw`
      INSERT INTO "BannerDailyStat" ("bannerId", "day", "views", "clicks")
      SELECT b."id", ${day}::date, v.views, v.clicks
      FROM unnest(${ids}::uuid[], ${ids.map((id) => (views.has(id) ? 1 : 0))}::int[], ${ids.map((id) => (clicks.has(id) ? 1 : 0))}::int[]) AS v(id, views, clicks)
      JOIN "Banner" b ON b."id" = v.id AND b."active" = true
      ON CONFLICT ("bannerId", "day") DO UPDATE
      SET "views" = "BannerDailyStat"."views" + EXCLUDED."views", "clicks" = "BannerDailyStat"."clicks" + EXCLUDED."clicks"`;
  }
}

@Module({ controllers: [BannersController] })
export class BannersModule {}
