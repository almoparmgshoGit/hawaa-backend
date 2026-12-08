import { Body, Controller, Delete, Get, Global, HttpCode, Module, Param, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';

import { CurrentUser, type UserPrincipal } from '../common/auth-context.js';
import { notFound } from '../common/errors.js';
import { uuid } from '../common/schemas.js';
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

@Global()
@Module({
  controllers: [MeNotificationsController, AdminAlertsController],
  providers: [NotificationsService, AdminAlertsService],
  exports: [NotificationsService, AdminAlertsService],
})
export class NotificationsModule {}
