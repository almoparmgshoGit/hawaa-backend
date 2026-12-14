import { Controller, Get, HttpCode, Injectable, Logger, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';

import { type AdminPrincipal, AdminApi, CurrentAdmin } from '../common/auth-context.js';
import { notFound } from '../common/errors.js';
import { uuid } from '../common/schemas.js';
import { addHours, sar } from '../common/time.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { AdminPermission } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Admin alerts (تنبيهات لوحة التحكم): every request/change that needs someone in the dashboard.
 * Each kind belongs to one permission → only admins who can act on it see it. `href` opens the page that handles it.
 */
export const ADMIN_ALERT_KINDS = {
  booking_new: { permission: 'BOOKINGS', label: 'حجز جديد' },
  booking_cancelled: { permission: 'BOOKINGS', label: 'إلغاء حجز' },
  expert_declined: { permission: 'BOOKINGS', label: 'اعتذار خبيرة' },
  expert_late: { permission: 'BOOKINGS', label: 'تأخر خبيرة' },
  accept_expired: { permission: 'BOOKINGS', label: 'حجز لم يُقبل' },
  complaint_new: { permission: 'COMPLAINTS', label: 'شكوى جديدة' },
  complaint_message: { permission: 'COMPLAINTS', label: 'رد على شكوى' },
  review_low: { permission: 'REVIEWS', label: 'تقييم منخفض' },
  withdrawal_new: { permission: 'WITHDRAWALS', label: 'طلب سحب مستحقات' },
  payout_batch: { permission: 'WITHDRAWALS', label: 'صرف دوري' },
  refund_pending: { permission: 'REFUNDS', label: 'استرداد بانتظار الموافقة' },
  join_new: { permission: 'JOIN_REQUESTS', label: 'طلب انضمام' },
  join_resubmitted: { permission: 'JOIN_REQUESTS', label: 'تعديل طلب انضمام' },
  photos_pending: { permission: 'PHOTOS', label: 'صور بانتظار المراجعة' },
  /** Development only (no SMS key): the sign-in code of a customer/expert, so it can be read from the dashboard. */
  dev_otp: { permission: 'CUSTOMERS', label: 'رمز تحقق (تطوير)' },
  /**
   * رسائل التحقق › «لوحة التحكم» or a test number (production too): the sign-in code instead of an SMS. Anyone who
   * reads it can sign in as that number → only admins who manage the integrations.
   */
  otp_code: { permission: 'INTEGRATIONS', label: 'رمز تحقق' },
} as const satisfies Record<string, { permission: AdminPermission; label: string }>;

export type AdminAlertKind = keyof typeof ADMIN_ALERT_KINDS;

export type AdminAlertInput = { kind: AdminAlertKind; title: string; body: string; href: string; dedupeKey?: string };

type Db = PrismaService | Prisma.TransactionClient;

/** Alerts older than this are deleted; the dropdown only counts recent ones. */
const KEEP_DAYS = 90;
const UNREAD_WINDOW_DAYS = 30;

export const riyals = (h: number) => `${sar(h).toLocaleString('en-US', { maximumFractionDigits: 2 })} ر.س`;
export const bookingNo = (n: number) => `#${String(n).padStart(5, '0')}`;

@Injectable()
export class AdminAlertsService {
  private readonly logger = new Logger('AdminAlerts');

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Records alerts. Pass the caller's transaction to make the alert part of the same change (it's only seen if the
   * change commits). Duplicates (same dedupeKey) are skipped without failing the transaction.
   */
  async raise(alerts: AdminAlertInput[], db: Db = this.prisma) {
    if (!alerts.length) return;
    await db.adminAlert.createMany({
      data: alerts.map((a) => ({
        kind: a.kind,
        permission: ADMIN_ALERT_KINDS[a.kind].permission,
        title: a.title.slice(0, 120),
        body: a.body.slice(0, 300),
        href: a.href,
        dedupeKey: a.dedupeKey ?? null,
      })),
      skipDuplicates: true,
    });
  }

  /** After a commit, without blocking or failing the caller. `build` may read data first. */
  fire(name: string, build: () => Promise<AdminAlertInput[]>) {
    build()
      .then((alerts) => this.raise(alerts))
      .catch((e: Error) => this.logger.error(`${name} failed: ${e.message}`));
  }

  /** Housekeeping, called from the notifications ticker. */
  async purgeOld(now = new Date()) {
    await this.prisma.adminAlert.deleteMany({ where: { createdAt: { lt: addHours(now, -KEEP_DAYS * 24) } } });
  }

  /** New work photos (service photos and معرض الأعمال) waiting for review: one alert per expert per source per batch (10-minute buckets). */
  async scanPendingPhotos(now = new Date()) {
    const since = addHours(now, -1);
    const [servicePhotos, portfolio] = await Promise.all([
      this.prisma.servicePhoto.findMany({
        where: { status: 'PENDING', createdAt: { gt: since }, service: { deletedAt: null } },
        select: { createdAt: true, service: { select: { expertId: true, name: true, expert: { select: { displayName: true } } } } },
        take: 500,
      }),
      this.prisma.storedFile.findMany({
        where: { kind: 'PORTFOLIO', reviewStatus: 'PENDING', createdAt: { gt: since }, owner: { expert: { isNot: null } } },
        select: { createdAt: true, ownerId: true, owner: { select: { expert: { select: { displayName: true } } } } },
        take: 500,
      }),
    ]);
    type Row = { expertId: string; name: string; createdAt: Date; portfolio: boolean };
    const rows: Row[] = [
      ...servicePhotos.map((r) => ({ expertId: r.service.expertId, name: r.service.expert.displayName, createdAt: r.createdAt, portfolio: false })),
      ...portfolio.flatMap((r) =>
        r.ownerId && r.owner?.expert ? [{ expertId: r.ownerId, name: r.owner.expert.displayName, createdAt: r.createdAt, portfolio: true }] : [],
      ),
    ];
    const groups = new Map<string, { expertId: string; portfolio: boolean; name: string; count: number; first: Date }>();
    for (const r of rows) {
      const key = `${r.portfolio ? 'portfolio' : 'photos'}:${r.expertId}`;
      const e = groups.get(key) ?? { expertId: r.expertId, portfolio: r.portfolio, name: r.name, count: 0, first: r.createdAt };
      e.count++;
      if (r.createdAt < e.first) e.first = r.createdAt;
      groups.set(key, e);
    }
    await this.raise(
      [...groups].map(([key, e]) => ({
        kind: 'photos_pending' as const,
        title: 'صور أعمال بانتظار المراجعة',
        body: `${e.name} أضافت ${e.count === 1 ? 'صورة جديدة' : `${e.count} صور جديدة`}${e.portfolio ? ' إلى معرض أعمالها' : ''}`,
        href: e.portfolio ? '/photos?source=PORTFOLIO' : '/photos?status=PENDING',
        dedupeKey: `${key}:${Math.floor(e.first.getTime() / 600_000)}`,
      })),
    );
  }

  // ───────────── Reading (per admin) ─────────────

  /** Only kinds her role can act on. */
  visibleTo(admin: AdminPrincipal): Prisma.AdminAlertWhereInput {
    return { permission: { in: admin.permissions } };
  }

  async unreadCount(admin: AdminPrincipal) {
    return this.prisma.adminAlert.count({
      where: { ...this.visibleTo(admin), createdAt: { gt: addHours(new Date(), -UNREAD_WINDOW_DAYS * 24) }, reads: { none: { adminId: admin.id } } },
    });
  }
}

const listQuery = z.object({
  /** Cursor: id of the last row of the previous page. */
  before: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  unread: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
});

/** The signed-in admin's alerts — any admin; each sees only the kinds of her permissions. */
@AdminApi()
@Controller('admin/alerts')
export class AdminAlertsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly alerts: AdminAlertsService,
  ) {}

  @Get()
  async list(@CurrentAdmin() admin: AdminPrincipal, @Query({ schema: listQuery }) q: z.infer<typeof listQuery>) {
    const visible = this.alerts.visibleTo(admin);
    const cursor = q.before ? await this.prisma.adminAlert.findFirst({ where: { id: q.before, ...visible }, select: { createdAt: true } }) : null;
    const [rows, unread] = await Promise.all([
      this.prisma.adminAlert.findMany({
        where: {
          ...visible,
          ...(cursor ? { createdAt: { lt: cursor.createdAt } } : {}),
          ...(q.unread ? { reads: { none: { adminId: admin.id } } } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: q.limit + 1,
        select: {
          id: true,
          kind: true,
          title: true,
          body: true,
          href: true,
          createdAt: true,
          reads: { where: { adminId: admin.id }, select: { readAt: true } },
        },
      }),
      this.alerts.unreadCount(admin),
    ]);
    return {
      items: rows.slice(0, q.limit).map(({ reads, ...a }) => ({ ...a, readAt: reads[0]?.readAt ?? null })),
      hasMore: rows.length > q.limit,
      unread,
    };
  }

  @Get('unread-count')
  async unreadCount(@CurrentAdmin() admin: AdminPrincipal) {
    return { unread: await this.alerts.unreadCount(admin) };
  }

  @Post(':id/read')
  @HttpCode(200)
  async read(@CurrentAdmin() admin: AdminPrincipal, @Param('id', { schema: uuid }) id: string) {
    const alert = await this.prisma.adminAlert.findFirst({ where: { id, ...this.alerts.visibleTo(admin) }, select: { id: true } });
    if (!alert) throw notFound();
    await this.prisma.adminAlertRead.createMany({ data: [{ alertId: id, adminId: admin.id }], skipDuplicates: true });
    return { ok: true };
  }

  @Post('read-all')
  @HttpCode(200)
  async readAll(@CurrentAdmin() admin: AdminPrincipal) {
    const unread = await this.prisma.adminAlert.findMany({
      where: { ...this.alerts.visibleTo(admin), reads: { none: { adminId: admin.id } } },
      select: { id: true },
      take: 1000,
    });
    await this.prisma.adminAlertRead.createMany({ data: unread.map((a) => ({ alertId: a.id, adminId: admin.id })), skipDuplicates: true });
    return { ok: true, count: unread.length };
  }
}
