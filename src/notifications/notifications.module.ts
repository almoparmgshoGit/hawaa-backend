import { Body, Controller, Delete, Get, Global, Headers, HttpCode, Logger, Module, Param, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';

import { CurrentUser, GuestApi, Public, type UserPrincipal } from '../common/auth-context.js';
import { safeEqual } from '../common/crypto.js';
import { env } from '../config/env.js';
import { notFound } from '../common/errors.js';
import { text, uuid } from '../common/schemas.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { EXPO_TOKEN } from './expo-push.js';
import { AdminAlertsController, AdminAlertsService } from './admin-alerts.js';
import { NotificationsService } from './notifications.service.js';

const listQuery = z.object({
  /** Cursor = id of the last row of the previous page. */
  before: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(30),
});

const tokenBody = z.strictObject({
  token: z.string().regex(EXPO_TOKEN, 'invalid push token'),
  platform: z.enum(['ios', 'android']),
});
const tokenDelete = z.strictObject({ token: z.string().regex(EXPO_TOKEN, 'invalid push token') });

/** A device keeps at most this many tokens per account (old ones dropped). */
const MAX_TOKENS_PER_USER = 10;

/** The signed-in user's inbox (customer and expert apps) and push-token registration. */
@Controller('me')
export class MeNotificationsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('notifications')
  async list(@CurrentUser() user: UserPrincipal, @Query({ schema: listQuery }) q: z.infer<typeof listQuery>) {
    const cursor = q.before ? await this.prisma.notification.findFirst({ where: { id: q.before, userId: user.id }, select: { createdAt: true } }) : null;
    const [items, unread] = await Promise.all([
      this.prisma.notification.findMany({
        where: { userId: user.id, ...(cursor ? { createdAt: { lt: cursor.createdAt } } : {}) },
        orderBy: { createdAt: 'desc' },
        take: q.limit + 1,
        select: { id: true, kind: true, title: true, body: true, link: true, readAt: true, createdAt: true },
      }),
      this.prisma.notification.count({ where: { userId: user.id, readAt: null } }),
    ]);
    return { items: items.slice(0, q.limit), hasMore: items.length > q.limit, unread };
  }

  @Get('notifications/unread-count')
  async unreadCount(@CurrentUser() user: UserPrincipal) {
    return { unread: await this.prisma.notification.count({ where: { userId: user.id, readAt: null } }) };
  }

  /** Opened (tapped in the inbox or from a push). Ownership in WHERE → someone else's id is a 404. */
  @Post('notifications/:id/read')
  @HttpCode(200)
  async read(@CurrentUser() user: UserPrincipal, @Param('id', { schema: uuid }) id: string) {
    const n = await this.prisma.notification.updateMany({ where: { id, userId: user.id, readAt: null }, data: { readAt: new Date() } });
    if (n.count === 0 && !(await this.prisma.notification.count({ where: { id, userId: user.id } }))) throw notFound();
    return { ok: true };
  }

  @Post('notifications/read-all')
  @HttpCode(200)
  async readAll(@CurrentUser() user: UserPrincipal) {
    const n = await this.prisma.notification.updateMany({ where: { userId: user.id, readAt: null }, data: { readAt: new Date() } });
    return { ok: true, count: n.count };
  }

  @Delete('notifications/:id')
  @HttpCode(200)
  async remove(@CurrentUser() user: UserPrincipal, @Param('id', { schema: uuid }) id: string) {
    const n = await this.prisma.notification.deleteMany({ where: { id, userId: user.id } });
    if (n.count === 0) throw notFound();
    return { ok: true };
  }

  /** Called after sign-in and whenever Expo hands the app a new token. The token moves to this account. */
  @Post('push-tokens')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  async register(@CurrentUser() user: UserPrincipal, @Body({ schema: tokenBody }) body: z.infer<typeof tokenBody>) {
    await this.prisma.$transaction(async (tx) => {
      await tx.pushToken.upsert({
        where: { token: body.token },
        create: { token: body.token, userId: user.id, platform: body.platform },
        update: { userId: user.id, platform: body.platform, lastSeenAt: new Date() },
      });
      const old = await tx.pushToken.findMany({ where: { userId: user.id }, orderBy: { lastSeenAt: 'desc' }, skip: MAX_TOKENS_PER_USER, select: { token: true } });
      if (old.length) await tx.pushToken.deleteMany({ where: { token: { in: old.map((t) => t.token) } } });
    });
    return { ok: true };
  }

  /** Sign-out on this device: stop pushing to it (only her own token can be removed). */
  @Post('push-tokens/remove')
  @HttpCode(200)
  async unregister(@CurrentUser() user: UserPrincipal, @Body({ schema: tokenDelete }) body: z.infer<typeof tokenDelete>) {
    await this.prisma.pushToken.deleteMany({ where: { token: body.token, userId: user.id } });
    return { ok: true };
  }
}

const releaseBody = z.strictObject({ title: text(60).optional(), body: text(160).optional() });
/** One release push at most this often (a retried script never pushes twice). */
const RELEASE_COOLDOWN_MS = 10 * 60_000;

/**
 * Called by hawaa-app's `npm run update` right after an OTA update is published: pushes «تحديث جديد» to every
 * device so people open the app (the update sheet takes it from there). Off unless RELEASE_PUSH_SECRET is set; the
 * secret travels in X-Release-Key and is compared in constant time. Anything wrong looks like a 404.
 */
@Controller('internal')
export class ReleasePushController {
  private readonly logger = new Logger('ReleasePush');
  private lastAt = 0;

  constructor(private readonly notifications: NotificationsService) {}

  @Public()
  @Post('app-updated')
  @HttpCode(202)
  @Throttle({ default: { ttl: 60 * 60_000, limit: 5 } })
  appUpdated(@Headers('x-release-key') key: string | undefined, @Body({ schema: releaseBody }) body: z.infer<typeof releaseBody>) {
    const secret = env.RELEASE_PUSH_SECRET;
    if (!secret || typeof key !== 'string' || !safeEqual(key, secret)) throw notFound();
    if (Date.now() - this.lastAt < RELEASE_COOLDOWN_MS) return { queued: false, reason: 'cooldown' };
    this.lastAt = Date.now();
    const title = body.title ?? 'تحديث جديد لحواء ✨';
    const text = body.body ?? 'افتحي التطبيق لتحصلي على آخر التحسينات';
    // Fire-and-forget: thousands of devices shouldn't hold the request open.
    void this.notifications
      .broadcastUpdate(title, text)
      .then((n) => this.logger.log(`release push accepted for ${n} devices`))
      .catch((e: unknown) => this.logger.error(`release push failed: ${String(e)}`));
    return { queued: true };
  }
}

/**
 * A device that allowed notifications — guests included (visitor token) — so app-wide pushes («تحديث جديد») reach
 * everyone. Holds no account link and no personal data: just the Expo token and the platform.
 */
@Controller('devices')
export class DevicePushController {
  constructor(private readonly prisma: PrismaService) {}

  @GuestApi()
  @Post('push-token')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  async register(@Body({ schema: tokenBody }) body: z.infer<typeof tokenBody>) {
    await this.prisma.devicePushToken.upsert({
      where: { token: body.token },
      create: { token: body.token, platform: body.platform },
      update: { platform: body.platform, lastSeenAt: new Date() },
    });
    return { ok: true };
  }
}

@Global()
@Module({
  controllers: [MeNotificationsController, AdminAlertsController, ReleasePushController, DevicePushController],
  providers: [NotificationsService, AdminAlertsService],
  exports: [NotificationsService, AdminAlertsService],
})
export class NotificationsModule {}
