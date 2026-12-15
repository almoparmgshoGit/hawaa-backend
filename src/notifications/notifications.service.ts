import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import { env } from '../config/env.js';
import { addHours, addMinutes, sar, utcToRiyadh } from '../common/time.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { type AlertKey, type Audience, CAMPAIGN_KIND, links, NEW_CUSTOMER_DAYS } from './alerts.js';
import { AdminAlertsService, bookingNo } from './admin-alerts.js';
import { sendPush } from './expo-push.js';
import { render, type TemplateId, type TemplateOverride, type TemplateVar } from './templates.js';
import { SmsService } from '../auth/sms.service.js';
import { lateAlertRange, lateSince } from '../bookings/late.js';

export type Draft = {
  userId: string;
  kind: string;
  title: string;
  body: string;
  link?: string | null;
  dedupeKey?: string | null;
  campaignId?: string;
  /** Also send title + body as an SMS (template setting). */
  sms?: boolean;
};

/** An automatic alert before its template is applied. */
type AlertDraft = {
  userId: string;
  tpl: TemplateId;
  vars: Partial<Record<TemplateVar, string>>;
  link?: string | null;
  dedupeKey?: string | null;
};

const INSERT_CHUNK = 1000;
const TICK_MS = 60_000;
/** Reminder windows: a tick every minute catches each one; the window width covers an API restart. */
const REMINDERS = [
  { key: '24h', from: 23, to: 24 },
  { key: '2h', from: 1, to: 2 },
] as const;
const REVIEW_AFTER_HOURS = 1;
const REVIEW_WINDOW_HOURS = 6;

const AR = 'ar-SA-u-ca-gregory-nu-latn';
const timeFmt = new Intl.DateTimeFormat(AR, { timeZone: 'Asia/Riyadh', hour: 'numeric', minute: '2-digit', hour12: true });
const dayFmt = new Intl.DateTimeFormat(AR, { timeZone: 'Asia/Riyadh', weekday: 'long', day: 'numeric', month: 'long' });

/** "اليوم 5:00 م" / "غداً 5:00 م" / "الأحد 23 نوفمبر 5:00 م" (Riyadh time). */
export function whenText(d: Date, now = new Date()) {
  const day = utcToRiyadh(d).date;
  const today = utcToRiyadh(now).date;
  const tomorrow = utcToRiyadh(addHours(now, 24)).date;
  const prefix = day === today ? 'اليوم' : day === tomorrow ? 'غداً' : dayFmt.format(d);
  return `${prefix} ${timeFmt.format(d)}`;
}

const customerName = (u: { firstName: string | null }) => u.firstName ?? 'العميلة';
const riyals = (h: number) => `${sar(h).toLocaleString('en-US', { maximumFractionDigits: 2 })} ر.س`;

const itemSelect = {
  id: true,
  expertId: true,
  serviceName: true,
  startsAt: true,
  booking: { select: { id: true, number: true, customerId: true, customer: { select: { firstName: true } } } },
  expert: { select: { displayName: true } },
} satisfies Prisma.BookingItemSelect;

/**
 * Notifications: in-app inbox rows + Expo push.
 *  - Event methods (bookingPaid, itemAccepted…) are called by other services AFTER their transaction commits.
 *    They never throw and never block the caller (fire-and-forget, errors logged) — a failed push must not undo a booking.
 *  - Automatic alerts respect the admin's on/off switch and are idempotent per (user, dedupeKey).
 *  - A one-minute ticker sends appointment reminders, review reminders and due scheduled campaigns.
 *    Safe with several instances: reminders dedupe on the unique key, campaigns are claimed with compare-and-set.
 */
@Injectable()
export class NotificationsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Notifications');
  private ticker?: NodeJS.Timeout;
  private switches?: { value: Map<string, boolean>; at: number };
  private templates?: { value: Map<string, TemplateOverride>; at: number };

  constructor(
    private readonly prisma: PrismaService,
    private readonly adminAlerts: AdminAlertsService,
    private readonly sms: SmsService,
  ) {}

  onModuleInit() {
    this.ticker = setInterval(() => void this.tick(), TICK_MS);
    this.ticker.unref();
  }

  onModuleDestroy() {
    clearInterval(this.ticker);
  }

  // ───────────── Delivery ─────────────

  /** Inserts inbox rows (skipping ones already sent for the same dedupeKey) and pushes the new ones. */
  async deliver(drafts: Draft[]) {
    let created = 0;
    let pushed = 0;
    for (let i = 0; i < drafts.length; i += INSERT_CHUNK) {
      const rows = await this.prisma.notification.createManyAndReturn({
        data: drafts.slice(i, i + INSERT_CHUNK).map((d) => ({
          userId: d.userId,
          kind: d.kind,
          title: d.title,
          body: d.body,
          link: d.link ?? null,
          dedupeKey: d.dedupeKey ?? null,
          campaignId: d.campaignId ?? null,
        })),
        skipDuplicates: true,
        select: { id: true, userId: true, title: true, body: true, link: true, dedupeKey: true },
      });
      created += rows.length;
      pushed += await this.push(rows);
      // SMS only for rows just created (a repeated event never texts twice).
      const smsKeys = new Set(drafts.slice(i, i + INSERT_CHUNK).filter((d) => d.sms).map((d) => `${d.userId}|${d.dedupeKey ?? ''}`));
      if (smsKeys.size) await this.text(rows.filter((r) => smsKeys.has(`${r.userId}|${r.dedupeKey ?? ''}`)));
    }
    return { created, pushed };
  }

  private async push(rows: { id: string; userId: string; title: string; body: string; link: string | null }[]) {
    if (!env.PUSH_ENABLED || !rows.length) return 0;
    const tokens = await this.prisma.pushToken.findMany({
      where: { userId: { in: [...new Set(rows.map((r) => r.userId))] } },
      select: { token: true, userId: true },
    });
    if (!tokens.length) return 0;
    const byUser = new Map<string, typeof tokens>();
    for (const t of tokens) byUser.set(t.userId, [...(byUser.get(t.userId) ?? []), t]);
    const messages = rows.flatMap((r) =>
      (byUser.get(r.userId) ?? []).map((t) => ({ to: t.token, title: r.title, body: r.body, data: { notificationId: r.id, link: r.link } })),
    );
    const { accepted, deadTokens } = await sendPush(messages);
    if (deadTokens.length) await this.prisma.pushToken.deleteMany({ where: { token: { in: deadTokens } } });
    return accepted;
  }

  /**
   * «تحديث جديد» — a push (no inbox row) to every registered device of an active account, after an app release.
   * Opening the app shows the update sheet. Returns how many pushes Expo accepted.
   */
  async broadcastUpdate(title: string, body: string) {
    if (!env.PUSH_ENABLED) return 0;
    // Devices not seen for 6 months are dropped (uninstalled apps that Expo hasn't reported yet).
    await this.prisma.devicePushToken.deleteMany({ where: { lastSeenAt: { lt: new Date(Date.now() - 183 * 86_400_000) } } });
    const [accounts, devices] = await Promise.all([
      this.prisma.pushToken.findMany({ where: { user: { status: 'ACTIVE', deletedAt: null } }, select: { token: true } }),
      // Guests too: every device that allowed notifications, signed in or not.
      this.prisma.devicePushToken.findMany({ select: { token: true } }),
    ]);
    const tokens = [...new Set([...accounts, ...devices].map((t) => t.token))];
    if (!tokens.length) return 0;
    const { accepted, deadTokens } = await sendPush(tokens.map((to) => ({ to, title, body, data: { notificationId: '', link: null } })));
    if (deadTokens.length) {
      await this.prisma.pushToken.deleteMany({ where: { token: { in: deadTokens } } });
      await this.prisma.devicePushToken.deleteMany({ where: { token: { in: deadTokens } } });
    }
    return accepted;
  }

  /** Notification as SMS to active accounts (blocked / deleted ones are skipped). */
  private async text(rows: { userId: string; title: string; body: string }[]) {
    if (!rows.length) return;
    const users = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.userId))] }, status: 'ACTIVE', deletedAt: null },
      select: { id: true, phone: true },
    });
    const phone = new Map(users.map((u) => [u.id, u.phone]));
    for (const r of rows) {
      const to = phone.get(r.userId);
      if (to) await this.sms.sendNotice(to, `${r.title}\n${r.body}`);
    }
  }

  /** Automatic alert: skipped when the admin switched it off; text from its template (admin's edit or default). */
  private async alert(key: AlertKey, drafts: AlertDraft[]) {
    if (!drafts.length || !(await this.isEnabled(key))) return;
    const overrides = await this.templateOverrides();
    await this.deliver(
      drafts.map(({ tpl, vars, ...d }) => {
        const m = render(tpl, vars, overrides.get(tpl));
        return { ...d, kind: key, title: m.title, body: m.body, sms: m.sms };
      }),
    );
  }

  private async templateOverrides() {
    if (!this.templates || Date.now() - this.templates.at > 10_000) {
      const rows = await this.prisma.notificationTemplate.findMany();
      this.templates = { value: new Map(rows.map((r) => [r.id, { title: r.title, body: r.body, sms: r.sms }])), at: Date.now() };
    }
    return this.templates.value;
  }

  invalidateTemplates() {
    this.templates = undefined;
  }

  async isEnabled(key: AlertKey) {
    if (!this.switches || Date.now() - this.switches.at > 10_000) {
      const rows = await this.prisma.autoAlertSetting.findMany();
      this.switches = { value: new Map(rows.map((r) => [r.key, r.enabled])), at: Date.now() };
    }
    return this.switches.value.get(key) ?? true;
  }

  invalidateSwitches() {
    this.switches = undefined;
  }

  /** Runs an event handler without blocking or failing the caller. */
  private fire(name: string, fn: () => Promise<unknown>) {
    fn().catch((e: Error) => this.logger.error(`${name} failed: ${e.message}`));
  }

  // ───────────── Booking events ─────────────

  /** Deposit paid → each expert in the booking gets the new request. */
  bookingPaid(bookingId: string) {
    this.adminAlerts.fire('bookingPaid', async () => {
      const b = await this.prisma.booking.findUnique({
        where: { id: bookingId },
        select: { number: true, customer: { select: { firstName: true } }, items: { select: { serviceName: true, startsAt: true }, orderBy: { startsAt: 'asc' } } },
      });
      if (!b?.items.length) return [];
      const services = b.items.map((i) => i.serviceName).join('، ');
      return [
        {
          kind: 'booking_new',
          title: `حجز جديد ${bookingNo(b.number)}`,
          body: `${customerName(b.customer)} — ${services} — ${whenText(b.items[0].startsAt)}`,
          href: `/bookings/${bookingId}`,
          dedupeKey: `booking_new:${bookingId}`,
        },
      ];
    });
    this.fire('bookingPaid', async () => {
      const items = await this.prisma.bookingItem.findMany({ where: { bookingId, status: 'ACTIVE' }, select: itemSelect });
      await this.alert(
        'booking_new',
        items.map((i) => ({
          userId: i.expertId,
          tpl: 'booking_new.expert',
          vars: { customer: customerName(i.booking.customer), service: i.serviceName, when: whenText(i.startsAt) },
          link: links.expertBooking(i.id),
          dedupeKey: `booking_new:${i.id}`,
        })),
      );
    });
  }

  itemAccepted(itemId: string) {
    this.fire('itemAccepted', async () => {
      const i = await this.prisma.bookingItem.findUnique({ where: { id: itemId }, select: { ...itemSelect, acceptedAt: true } });
      if (!i?.acceptedAt) return;
      await this.alert('booking_accepted', [
        {
          userId: i.booking.customerId,
          tpl: 'booking_accepted.customer',
          vars: { expert: i.expert.displayName, service: i.serviceName, when: whenText(i.startsAt) },
          link: links.order(i.booking.id),
          dedupeKey: `booking_accepted:${i.id}:${i.acceptedAt.getTime()}`,
        },
      ]);
    });
  }

  /** The expert never accepted → declined by the system with a full refund. Both sides hear about it. */
  itemsExpiredUnaccepted(itemIds: string[]) {
    if (!itemIds.length) return;
    this.adminAlerts.fire('itemsExpiredUnaccepted', async () => {
      const items = await this.prisma.bookingItem.findMany({ where: { id: { in: itemIds } }, select: itemSelect });
      return items.map((i) => ({
        kind: 'accept_expired' as const,
        title: `حجز أُلغي لعدم القبول ${bookingNo(i.booking.number)}`,
        body: `${i.expert.displayName} لم تقبل ${i.serviceName} — ${whenText(i.startsAt)} في المهلة`,
        href: `/bookings/${i.booking.id}`,
        dedupeKey: `accept_expired:${i.id}`,
      }));
    });
    this.fire('itemsExpiredUnaccepted', async () => {
      const items = await this.prisma.bookingItem.findMany({
        where: { id: { in: itemIds }, status: 'CANCELLED' },
        select: { ...itemSelect, refundHalalas: true },
      });
      const drafts: AlertDraft[] = [];
      for (const i of items) {
        const refund = await this.refundPhrase(i.id);
        drafts.push(
          {
            userId: i.booking.customerId,
            tpl: 'accept_expired.customer',
            vars: { expert: i.expert.displayName, service: i.serviceName, when: whenText(i.startsAt), refund },
            link: links.order(i.booking.id),
            dedupeKey: `accept_expired:${i.id}`,
          },
          {
            userId: i.expertId,
            tpl: 'accept_expired.expert',
            vars: { service: i.serviceName, when: whenText(i.startsAt) },
            link: links.expertBooking(i.id),
            dedupeKey: `accept_expired:${i.id}`,
          },
        );
      }
      await this.alert('accept_expired', drafts);
    });
  }

  /** An admin rejected one of her work photos. */
  photoRejected(expertId: string, serviceName: string, reason: string) {
    this.fire('photoRejected', () =>
      this.alert('photo_review', [
        {
          userId: expertId,
          tpl: 'photo_review.expert',
          vars: { service: serviceName, reason: reason.slice(0, 140) },
          link: links.expertHome,
          dedupeKey: `photo_review:${randomUUID()}`,
        },
      ]),
    );
  }

  /** An admin approved some of her work photos (one notification per expert per approval). */
  photosApproved(byExpert: Map<string, number>, portfolio: boolean) {
    this.fire('photosApproved', () =>
      this.alert(
        'photo_review',
        [...byExpert].map(([userId, count]) => ({
          userId,
          tpl: 'photo_review.approved' as const,
          vars: { count: String(count) },
          link: portfolio ? links.gallery : links.expertServices,
          dedupeKey: `photo_approved:${randomUUID()}`,
        })),
      ),
    );
  }

  /** An admin changed her account status (suspended / unavailable / active again). */
  expertStatusChanged(expertId: string, status: 'ACTIVE' | 'UNAVAILABLE' | 'SUSPENDED', reason?: string | null) {
    const tpl = status === 'SUSPENDED' ? 'account_status.suspended' : status === 'UNAVAILABLE' ? 'account_status.unavailable' : 'account_status.active';
    this.fire('expertStatusChanged', () =>
      this.alert('account_status', [
        {
          userId: expertId,
          tpl,
          vars: { reason_part: reason ? ` — ${reason.slice(0, 160)}` : '' },
          link: status === 'SUSPENDED' ? links.support : links.expertHome,
          dedupeKey: `account_status:${randomUUID()}`,
        },
      ]),
    );
  }

  /** An admin changed something on her services or her page. */
  expertChangedByAdmin(
    expertId: string,
    change: 'service_created' | 'service_updated' | 'service_deleted' | 'service_blocked' | 'service_unblocked' | 'profile',
    vars: { service?: string; reason?: string } = {},
  ) {
    this.fire('expertChangedByAdmin', () =>
      this.alert('expert_admin_change', [
        {
          userId: expertId,
          tpl: `expert_admin_change.${change}`,
          vars: { service: vars.service, reason: vars.reason?.slice(0, 160) },
          link: change === 'profile' ? links.expertAccount : links.expertServices,
          dedupeKey: `admin_change:${randomUUID()}`,
        },
      ]),
    );
  }

  /** An admin added or deducted loyalty points. */
  pointsAdjusted(customerId: string, points: number, note?: string | null) {
    this.fire('pointsAdjusted', () =>
      this.alert('points_adjusted', [
        {
          userId: customerId,
          tpl: points > 0 ? 'points_adjusted.added' : 'points_adjusted.deducted',
          vars: { points: String(Math.abs(points)), reason_part: note ? ` — ${note.slice(0, 140)}` : '' },
          link: links.loyalty,
          dedupeKey: `points:${randomUUID()}`,
        },
      ]),
    );
  }

  /** An admin closed her complaint. */
  complaintResolved(complaintId: string) {
    this.fire('complaintResolved', async () => {
      const c = await this.prisma.complaint.findUnique({ where: { id: complaintId }, select: { customerId: true, subject: true } });
      if (!c) return;
      await this.alert('complaint_reply', [
        {
          userId: c.customerId,
          tpl: 'complaint_reply.resolved',
          vars: { subject: c.subject.slice(0, 60) },
          link: links.ticket(complaintId),
          dedupeKey: `complaint_resolved:${complaintId}:${Date.now()}`,
        },
      ]);
    });
  }

  /** " — سيُسترد … / أُضيف … لمحفظتك / الاسترداد قيد المراجعة" for a cancelled service, from its Refund row. */
  private async refundPhrase(itemId: string) {
    const r = await this.prisma.refund.findUnique({ where: { refKey: `item:${itemId}` }, select: { status: true, destination: true, amountHalalas: true, requestedHalalas: true } });
    if (!r) return '';
    if (r.status === 'PENDING_APPROVAL') return ` — طلب استرداد ${riyals(r.requestedHalalas)} قيد المراجعة`;
    if (r.status === 'REJECTED') return '';
    return r.destination === 'WALLET' ? ` وأُضيف ${riyals(r.amountHalalas)} لمحفظتك` : ` وسيُعاد ${riyals(r.amountHalalas)} إلى وسيلة الدفع`;
  }

  /** A refund was decided / completed by staff → the customer hears the outcome. */
  refundUpdated(refundId: string) {
    this.fire('refundUpdated', async () => {
      const r = await this.prisma.refund.findUnique({ where: { id: refundId }, include: { booking: { select: { id: true, number: true } } } });
      if (!r) return;
      const vars = { booking: `HW-${r.booking.number}`, amount: riyals(r.amountHalalas) };
      const msg: { tpl: TemplateId; vars: AlertDraft['vars'] } | null =
        r.status === 'REJECTED'
          ? { tpl: 'refund.rejected', vars: { ...vars, reason_part: r.decisionNote ? ` — ${r.decisionNote.slice(0, 120)}` : '' } }
          : r.status === 'COMPLETED' && r.destination === 'WALLET'
            ? { tpl: 'refund.wallet', vars }
            : r.status === 'COMPLETED'
              ? { tpl: 'refund.card', vars }
              : r.status === 'PROCESSING'
                ? { tpl: 'refund.approved', vars }
                : null;
      if (!msg) return;
      await this.alert('refund', [{ userId: r.customerId, ...msg, link: links.order(r.booking.id), dedupeKey: `refund:${r.id}:${r.status}` }]);
    });
  }

  itemDeparted(itemId: string) {
    this.fire('itemDeparted', async () => {
      const i = await this.prisma.bookingItem.findUnique({ where: { id: itemId }, select: itemSelect });
      if (!i) return;
      await this.alert('on_the_way', [
        {
          userId: i.booking.customerId,
          tpl: 'on_the_way.customer',
          vars: { expert: i.expert.displayName, service: i.serviceName },
          link: links.order(i.booking.id),
          dedupeKey: `on_the_way:${i.id}:${i.startsAt.getTime()}`,
        },
      ]);
    });
  }

  /**
   * The expert finished a service → her next customer is told when she'll arrive. Deliberately says nothing about
   * travel or the previous visit: the customer only needs the time (and contacts the expert for anything else).
   * One notification per (item, eta) — a later finish with a new eta sends an update.
   */
  arrivalEta(itemId: string) {
    this.fire('arrivalEta', async () => {
      const i = await this.prisma.bookingItem.findUnique({ where: { id: itemId }, select: { ...itemSelect, etaAt: true, status: true } });
      if (!i?.etaAt || i.status !== 'ACTIVE') return;
      await this.alert('arrival_eta', [
        {
          userId: i.booking.customerId,
          tpl: 'arrival_eta.customer',
          vars: { expert: i.expert.displayName, when: whenText(i.etaAt) },
          link: links.order(i.booking.id),
          dedupeKey: `arrival_eta:${i.id}:${i.etaAt.getTime()}`,
        },
      ]);
    });
  }

  /**
   * Services cancelled. Customer cancels → experts; expert declines → admins only (never the customer);
   * admin → both. Experts only hear about bookings that were paid (they never saw an unpaid one).
   */
  itemsCancelled(itemIds: string[], by: 'customer' | 'expert' | 'admin' | 'system') {
    if (by === 'system' || !itemIds.length) return;
    if (by === 'customer' || by === 'expert') {
      this.adminAlerts.fire('itemsCancelled', async () => {
        const items = await this.prisma.bookingItem.findMany({ where: { id: { in: itemIds }, status: 'CANCELLED' }, select: { ...itemSelect, cancelReason: true } });
        return items.map((i) => ({
          kind: by === 'expert' ? ('expert_declined' as const) : ('booking_cancelled' as const),
          title: by === 'expert' ? `اعتذار خبيرة — حجز ${bookingNo(i.booking.number)}` : `إلغاء من العميلة — حجز ${bookingNo(i.booking.number)}`,
          body: `${by === 'expert' ? i.expert.displayName : customerName(i.booking.customer)}: ${i.serviceName} — ${whenText(i.startsAt)}${i.cancelReason ? ` — ${i.cancelReason}` : ''}`,
          href: `/bookings/${i.booking.id}`,
          dedupeKey: `cancelled:${i.id}`,
        }));
      });
    }
    this.fire('itemsCancelled', async () => {
      const items = await this.prisma.bookingItem.findMany({
        where: { id: { in: itemIds }, status: 'CANCELLED' },
        select: { ...itemSelect, refundHalalas: true, booking: { select: { ...itemSelect.booking.select, payments: { where: { status: 'PAID' }, select: { id: true } } } } },
      });
      const drafts: AlertDraft[] = [];
      for (const i of items) {
        const paid = i.booking.payments.length > 0;
        if (by !== 'expert' && paid) {
          drafts.push({
            userId: i.expertId,
            tpl: 'booking_cancelled.expert',
            vars: { by: by === 'admin' ? 'الإدارة' : customerName(i.booking.customer), service: i.serviceName, when: whenText(i.startsAt) },
            link: links.expertBooking(i.id),
            dedupeKey: `cancelled:${i.id}`,
          });
        }
        // An expert's decline is never pushed to the customer — the admin team handles it (alert above).
        if (by === 'admin') {
          const refund = await this.refundPhrase(i.id);
          drafts.push({
            userId: i.booking.customerId,
            tpl: 'booking_cancelled.customer',
            vars: { service: i.serviceName, when: whenText(i.startsAt), refund },
            link: links.order(i.booking.id),
            dedupeKey: `cancelled:${i.id}`,
          });
        }
      }
      await this.alert('booking_cancelled', drafts);
    });
  }

  itemRescheduled(itemId: string, by: 'customer' | 'admin') {
    this.fire('itemRescheduled', async () => {
      const i = await this.prisma.bookingItem.findUnique({ where: { id: itemId }, select: { ...itemSelect, rescheduleCount: true } });
      if (!i) return;
      const key = `rescheduled:${i.id}:${i.rescheduleCount}`;
      const drafts: AlertDraft[] = [
        {
          userId: i.expertId,
          tpl: 'booking_rescheduled.expert',
          vars: { service: i.serviceName, customer: customerName(i.booking.customer), when: whenText(i.startsAt) },
          link: links.expertBooking(i.id),
          dedupeKey: key,
        },
      ];
      if (by === 'admin') {
        drafts.push({
          userId: i.booking.customerId,
          tpl: 'booking_rescheduled.customer',
          vars: { service: i.serviceName, when: whenText(i.startsAt) },
          link: links.order(i.booking.id),
          dedupeKey: key,
        });
      }
      await this.alert('booking_rescheduled', drafts);
    });
  }

  // ───────────── Other events ─────────────

  expertWarned(expertId: string, reason: string) {
    this.fire('expertWarned', () =>
      this.alert('warning', [
        { userId: expertId, tpl: 'warning.warning', vars: { reason: reason.slice(0, 180) }, link: links.expertHome, dedupeKey: `warning:${Date.now()}` },
      ]),
    );
  }

  /** An admin applied a penalty (pause / fine; a ban signs her out, she still finds it in her inbox). */
  expertPenalized(expertId: string, tpl: 'warning.ban' | 'warning.pause' | 'warning.fine', vars: AlertDraft['vars'], penaltyId: string) {
    this.fire('expertPenalized', () => this.alert('warning', [{ userId: expertId, tpl, vars, link: links.expertHome, dedupeKey: `penalty:${penaltyId}` }]));
  }

  /** Part of a booking earning went to an open fine. */
  fineCollected(expertId: string, amountHalalas: number, bookingNumber: string, itemId: string) {
    this.fire('fineCollected', () =>
      this.alert('warning', [
        {
          userId: expertId,
          tpl: 'warning.fine_collected',
          vars: { amount: riyals(amountHalalas), booking: bookingNumber },
          link: links.wallet,
          dedupeKey: `fine:${itemId}`,
        },
      ]),
    );
  }

  /**
   * The expert declined a service → the admins only (re-assign or cancel). The customer is NOT told; the booking
   * stays as it was on her side until the admins act.
   */
  itemDeclined(itemId: string, reason: string) {
    this.adminAlerts.fire('itemDeclined', async () => {
      const i = await this.prisma.bookingItem.findUnique({ where: { id: itemId }, select: itemSelect });
      if (!i) return [];
      return [
        {
          kind: 'expert_declined' as const,
          title: `اعتذار خبيرة — حجز ${bookingNo(i.booking.number)} بانتظار الإسناد`,
          body: `${i.expert.displayName}: ${i.serviceName} — ${whenText(i.startsAt)} — ${reason}`,
          href: `/bookings/${i.booking.id}`,
          dedupeKey: `declined:${i.id}:${Date.now()}`,
        },
      ];
    });
  }

  /** Re-assigned by an admin: the new expert gets it as a new request; an expert it was taken from (not declined) is told. */
  itemReassigned(itemId: string, fromExpertId: string | null) {
    this.fire('itemReassigned', async () => {
      const i = await this.prisma.bookingItem.findUnique({ where: { id: itemId }, select: { ...itemSelect, assignedAt: true } });
      if (!i) return;
      const key = `reassigned:${i.id}:${i.assignedAt?.getTime() ?? 0}`;
      await this.alert('booking_new', [
        {
          userId: i.expertId,
          tpl: 'booking_new.assigned',
          vars: { service: i.serviceName, customer: customerName(i.booking.customer), when: whenText(i.startsAt) },
          link: links.expertBooking(i.id),
          dedupeKey: key,
        },
      ]);
      if (fromExpertId && fromExpertId !== i.expertId) {
        await this.alert('booking_cancelled', [
          {
            userId: fromExpertId,
            tpl: 'booking_cancelled.moved',
            vars: { service: i.serviceName, when: whenText(i.startsAt) },
            link: links.expertHome,
            dedupeKey: key,
          },
        ]);
      }
    });
  }

  /** A declined service nobody re-assigned by its start → cancelled with a full refund. The customer isn't told why. */
  itemsDeclinedExpired(itemIds: string[]) {
    if (!itemIds.length) return;
    this.adminAlerts.fire('itemsDeclinedExpired', async () => {
      const items = await this.prisma.bookingItem.findMany({ where: { id: { in: itemIds } }, select: itemSelect });
      return items.map((i) => ({
        kind: 'booking_cancelled' as const,
        title: `أُلغي حجز لم يُسند ${bookingNo(i.booking.number)}`,
        body: `${i.serviceName} — ${whenText(i.startsAt)}: اعتذرت الخبيرة ولم يُسند لخبيرة أخرى قبل الموعد — استرداد كامل`,
        href: `/bookings/${i.booking.id}`,
        dedupeKey: `declined_expired:${i.id}`,
      }));
    });
    this.fire('itemsDeclinedExpired', async () => {
      const items = await this.prisma.bookingItem.findMany({ where: { id: { in: itemIds }, status: 'CANCELLED' }, select: itemSelect });
      const drafts: AlertDraft[] = [];
      for (const i of items) {
        drafts.push({
          userId: i.booking.customerId,
          tpl: 'booking_cancelled.unassigned',
          vars: { service: i.serviceName, when: whenText(i.startsAt), refund: await this.refundPhrase(i.id) },
          link: links.order(i.booking.id),
          dedupeKey: `cancelled:${i.id}`,
        });
      }
      await this.alert('booking_cancelled', drafts);
    });
  }

  /** تصفية: an admin paid her dues by hand. */
  settlementPaid(settlementId: string) {
    this.fire('settlementPaid', async () => {
      const s = await this.prisma.settlement.findUnique({ where: { id: settlementId } });
      if (!s) return;
      await this.alert('payout', [
        {
          userId: s.expertId,
          tpl: 'payout.settlement',
          vars: {
            amount: riyals(s.amountHalalas),
            account: `${s.accountLabel}${s.accountLast4 ? ` (••${s.accountLast4})` : ''}`,
            ref: s.transferRef ? ` — رقم العملية ${s.transferRef}` : '',
          },
          link: links.wallet,
          dedupeKey: `settlement:${s.id}`,
        },
      ]);
    });
  }

  withdrawalDecided(withdrawalId: string) {
    this.fire('withdrawalDecided', async () => {
      const w = await this.prisma.withdrawal.findUnique({ where: { id: withdrawalId } });
      if (!w || w.status === 'PENDING') return;
      const ok = w.status === 'TRANSFERRED';
      await this.alert('payout', [
        {
          userId: w.expertId,
          ...(ok
            ? {
                tpl: 'payout.transferred' as const,
                vars: { amount: riyals(w.amountHalalas - w.feeHalalas), account: `${w.bankName} (••${w.ibanLast4})`, ref: w.transferRef ? ` — رقم الحوالة ${w.transferRef}` : '' },
              }
            : { tpl: 'payout.rejected' as const, vars: { amount: riyals(w.amountHalalas), reason_part: w.rejectReason ? ` — السبب: ${w.rejectReason}` : '' } }),
          link: links.wallet,
          dedupeKey: `payout:${w.id}`,
        },
      ]);
    });
  }

  joinDecided(requestId: string) {
    this.fire('joinDecided', async () => {
      const r = await this.prisma.joinRequest.findUnique({ where: { id: requestId } });
      if (!r) return;
      const msg: { tpl: TemplateId; vars: AlertDraft['vars']; link: string } | null =
        r.status === 'APPROVED'
          ? { tpl: 'join.approved', vars: {}, link: links.expertHome }
          : r.status === 'REJECTED'
            ? { tpl: 'join.rejected', vars: { reason_part: r.rejectReason ? ` — ${r.rejectReason}` : '' }, link: links.join }
            : r.status === 'CHANGES_REQUESTED'
              ? {
                  tpl: 'join.changes',
                  vars: { note: r.changeNote?.slice(0, 160) ?? 'عدّلي البيانات المطلوبة وأعيدي الإرسال' },
                  // Opens the "complete your data" screen directly — only the fields the admin asked for.
                  link: links.joinFix(r.id),
                }
              : null;
      if (!msg) return;
      await this.alert('join', [{ userId: r.userId, ...msg, dedupeKey: `join:${r.id}:${r.status}:${r.revision}` }]);
    });
  }

  /** A note the admin shared with the applicant (ملاحظة على طلب الانضمام). */
  joinNote(noteId: string) {
    this.fire('joinNote', async () => {
      const n = await this.prisma.joinRequestNote.findUnique({
        where: { id: noteId },
        select: { id: true, text: true, shared: true, request: { select: { userId: true } } },
      });
      if (!n?.shared) return;
      await this.alert('join', [
        { userId: n.request.userId, tpl: 'join.note', vars: { note: n.text.slice(0, 160) }, link: links.join, dedupeKey: `join_note:${n.id}` },
      ]);
    });
  }

  complaintReplied(complaintId: string, text: string) {
    this.fire('complaintReplied', async () => {
      const c = await this.prisma.complaint.findUnique({ where: { id: complaintId }, select: { customerId: true, subject: true } });
      if (!c) return;
      await this.alert('complaint_reply', [
        {
          userId: c.customerId,
          tpl: 'complaint_reply.customer',
          vars: { subject: c.subject.slice(0, 60), reply: text.slice(0, 180) },
          link: links.ticket(complaintId),
          dedupeKey: `complaint:${complaintId}:${Date.now()}`,
        },
      ]);
    });
  }

  // ───────────── Ticker ─────────────

  private running = false;

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      await this.sendReminders().catch((e: Error) => this.logger.error(`reminders failed: ${e.message}`));
      await this.sendReviewReminders().catch((e: Error) => this.logger.error(`review reminders failed: ${e.message}`));
      await this.sendLateAlerts().catch((e: Error) => this.logger.error(`late alerts failed: ${e.message}`));
      await this.dispatchDueCampaigns().catch((e: Error) => this.logger.error(`campaigns failed: ${e.message}`));
      await this.adminAlerts.scanPendingPhotos().catch((e: Error) => this.logger.error(`photo alerts failed: ${e.message}`));
      if (new Date().getUTCMinutes() === 0) await this.adminAlerts.purgeOld().catch(() => undefined);
    } finally {
      this.running = false;
    }
  }

  /** 24h and 2h before each active service — to the customer and the expert. Rescheduling gives new reminders. */
  async sendReminders(now = new Date()) {
    if (!(await this.isEnabled('reminder'))) return;
    for (const r of REMINDERS) {
      const items = await this.prisma.bookingItem.findMany({
        where: {
          status: 'ACTIVE',
          // A declined service waits for its new expert — no reminder until it's re-assigned.
          declinedAt: null,
          startsAt: { gt: addHours(now, r.from), lte: addHours(now, r.to) },
          booking: { status: { in: ['UPCOMING', 'IN_PROGRESS'] } },
          // Booked/moved inside the window → she just chose this time, no "reminder" needed.
          OR: [{ rescheduledAt: null }, { rescheduledAt: { lt: addHours(now, -1) } }],
        },
        select: { ...itemSelect, booking: { select: { ...itemSelect.booking.select, createdAt: true } } },
        take: 2000,
      });
      const drafts = items
        .filter((i) => i.booking.createdAt < addHours(now, -1))
        .flatMap((i) => {
          const key = `reminder:${r.key}:${i.id}:${i.startsAt.getTime()}`;
          const when = whenText(i.startsAt, now);
          return [
            { userId: i.booking.customerId, tpl: 'reminder.customer', vars: { service: i.serviceName, expert: i.expert.displayName, when }, link: links.order(i.booking.id), dedupeKey: key },
            { userId: i.expertId, tpl: 'reminder.expert', vars: { service: i.serviceName, customer: customerName(i.booking.customer), when }, link: links.expertBooking(i.id), dedupeKey: key },
          ] satisfies AlertDraft[];
        });
      await this.alert('reminder', drafts);
    }
  }

  /**
   * تأخر الخبيرة: the appointment (or the arrival time she was told) passed and the expert hasn't tapped «أنا في الطريق».
   * The customer is told and, in the order page, offered: wait, contact the expert, change the time or complain.
   * The expert gets a nudge. Once per (service, time) — a new time after rescheduling can alert again.
   */
  async sendLateAlerts(now = new Date()) {
    const { startsFrom, dueBy } = lateAlertRange(now);
    const items = await this.prisma.bookingItem.findMany({
      where: {
        status: 'ACTIVE',
        declinedAt: null,
        departedAt: null,
        startsAt: { gt: startsFrom, lte: dueBy },
        OR: [{ etaAt: null }, { etaAt: { lte: dueBy } }],
        booking: { status: { in: ['UPCOMING', 'IN_PROGRESS'] } },
      },
      select: { ...itemSelect, status: true, departedAt: true, etaAt: true, booking: { select: { ...itemSelect.booking.select, status: true } } },
      take: 2000,
    });
    const late = items.filter((i) => lateSince({ ...i, bookingStatus: i.booking.status }, now));
    // The dashboard is told whatever the app-side switch says.
    await this.adminAlerts.raise(
      late.map((i) => ({
        kind: 'expert_late' as const,
        title: `تأخر خبيرة — حجز ${bookingNo(i.booking.number)}`,
        body: `${i.expert.displayName} لم تتوجه بعد لموعد ${i.serviceName} مع ${customerName(i.booking.customer)} — ${whenText(i.startsAt, now)}`,
        href: `/bookings/${i.booking.id}`,
        dedupeKey: `expert_late:${i.id}:${i.startsAt.getTime()}`,
      })),
    );
    if (!(await this.isEnabled('expert_late'))) return;
    const drafts = late
      .flatMap((i) => {
        const key = `expert_late:${i.id}:${i.startsAt.getTime()}`;
        return [
          {
            userId: i.booking.customerId,
            tpl: 'expert_late.customer' as const,
            vars: { expert: i.expert.displayName, service: i.serviceName },
            link: links.order(i.booking.id),
            dedupeKey: key,
          },
          {
            userId: i.expertId,
            tpl: 'expert_late.expert' as const,
            vars: { service: i.serviceName, customer: customerName(i.booking.customer) },
            link: links.expertBooking(i.id),
            dedupeKey: key,
          },
        ];
      });
    await this.alert('expert_late', drafts);
  }

  /** An hour after a completed service with no review yet. */
  async sendReviewReminders(now = new Date()) {
    if (!(await this.isEnabled('review'))) return;
    const items = await this.prisma.bookingItem.findMany({
      where: {
        status: 'COMPLETED',
        completedAt: { gt: addHours(now, -REVIEW_AFTER_HOURS - REVIEW_WINDOW_HOURS), lte: addHours(now, -REVIEW_AFTER_HOURS) },
        review: null,
      },
      select: itemSelect,
      take: 2000,
    });
    await this.alert(
      'review',
      items.map((i) => ({
        userId: i.booking.customerId,
        tpl: 'review.customer',
        vars: { service: i.serviceName, expert: i.expert.displayName },
        link: links.order(i.booking.id),
        dedupeKey: `review:${i.id}`,
      })),
    );
  }

  // ───────────── Campaigns ─────────────

  /** Who a campaign reaches (active accounts only). */
  audienceWhere(audience: Audience, cityIds: string[], includeExperts: boolean): Prisma.UserWhereInput {
    const city = cityIds.length ? { in: cityIds } : undefined;
    const experts: Prisma.UserWhereInput = { role: 'EXPERT', status: 'ACTIVE', ...(cityIds.length ? { expert: { serviceCityIds: { hasSome: cityIds } } } : {}) };
    if (audience === 'experts') return experts;
    const customers: Prisma.UserWhereInput = {
      role: 'CUSTOMER',
      status: 'ACTIVE',
      ...(city ? { cityId: city } : {}),
      ...(audience === 'points' ? { loyaltyPoints: { gt: 0 } } : {}),
      ...(audience === 'new' ? { createdAt: { gte: addMinutes(new Date(), -NEW_CUSTOMER_DAYS * 24 * 60) } } : {}),
    };
    return includeExperts ? { OR: [customers, experts] } : customers;
  }

  /** Claims due campaigns (SCHEDULED → SENDING, compare-and-set) and sends them. */
  async dispatchDueCampaigns(now = new Date()) {
    const due = await this.prisma.notificationCampaign.findMany({
      where: { status: 'SCHEDULED', scheduledAt: { lte: now } },
      select: { id: true },
      orderBy: { scheduledAt: 'asc' },
      take: 5,
    });
    for (const { id } of due) await this.sendCampaign(id);
  }

  async sendCampaign(id: string) {
    const claimed = await this.prisma.notificationCampaign.updateMany({ where: { id, status: 'SCHEDULED' }, data: { status: 'SENDING' } });
    if (claimed.count !== 1) return;
    const c = await this.prisma.notificationCampaign.findUniqueOrThrow({ where: { id } });
    try {
      const users = await this.prisma.user.findMany({
        where: this.audienceWhere(c.audience as Audience, c.cityIds, c.includeExperts),
        select: { id: true },
      });
      const r = await this.deliver(
        users.map((u) => ({ userId: u.id, kind: CAMPAIGN_KIND, title: c.title, body: c.body, link: c.link, campaignId: c.id, dedupeKey: `campaign:${c.id}` })),
      );
      const recipients = await this.prisma.notification.count({ where: { campaignId: id } });
      await this.prisma.notificationCampaign.update({ where: { id }, data: { status: 'SENT', sentAt: new Date(), recipients, pushed: { increment: r.pushed } } });
    } catch (e) {
      // Rows already inserted stay (dedupeKey) — retrying finishes the rest without duplicates.
      await this.prisma.notificationCampaign.update({ where: { id }, data: { status: 'SCHEDULED' } });
      throw e;
    }
  }
}


