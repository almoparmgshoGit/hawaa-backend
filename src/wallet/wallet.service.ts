import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';

import type { AdminPrincipal } from '../common/auth-context.js';
import { AuditService } from '../common/audit.service.js';
import { decrypt } from '../common/crypto.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { utcToRiyadh } from '../common/time.js';
import type { PlatformSettings } from '../generated/prisma/client.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { AdminAlertsService, riyals } from '../notifications/admin-alerts.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';

export const WEEKDAYS_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

const weekdaysOf = (s: Pick<PlatformSettings, 'settlementWeekdays'>) => {
  const days = [...new Set((s.settlementWeekdays ?? []).filter((d) => d >= 0 && d <= 6))].sort();
  return days.length ? days : [0];
};

/** Riyadh date of the next settlement day (today counts). */
export function nextSettlementDate(s: Pick<PlatformSettings, 'settlementWeekdays'>, now = new Date()) {
  const days = weekdaysOf(s);
  const d = new Date(`${utcToRiyadh(now).date}T00:00:00Z`);
  for (let i = 0; i < 7; i++) {
    if (days.includes(d.getUTCDay())) break;
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return d.toISOString().slice(0, 10);
}

/** "كل أحد وأربعاء" */
export const settlementDaysLabel = (s: Pick<PlatformSettings, 'settlementWeekdays'>) =>
  `كل ${weekdaysOf(s)
    .map((d) => WEEKDAYS_AR[d])
    .join(' و')}`;

type Account = { method: string; label: string; last4: string; number: string | null };

/** Where her dues go: bank (IBAN, stored encrypted) or STC Pay (mobile). `number` only when `full`. */
function accountOf(
  p: { payoutMethod: string; payoutBankName: string | null; payoutIbanEnc: string | null; payoutIbanLast4: string | null; payoutPhone: string | null },
  full = false,
): Account | null {
  if (p.payoutMethod === 'STC_PAY') {
    if (!p.payoutPhone) return null;
    return { method: 'STC_PAY', label: 'STC Pay', last4: p.payoutPhone.slice(-4), number: full ? p.payoutPhone : null };
  }
  if (!p.payoutIbanEnc || !p.payoutIbanLast4) return null;
  return { method: 'BANK', label: p.payoutBankName ?? 'تحويل بنكي', last4: p.payoutIbanLast4, number: full ? decrypt(p.payoutIbanEnc) : null };
}

const PAYOUT_FIELDS = { payoutMethod: true, payoutBankName: true, payoutIbanEnc: true, payoutIbanLast4: true, payoutPhone: true } as const;

/**
 * مستحقات الخبيرات (no withdrawals): every completed service adds her share to the ledger (WalletTxn) and to
 * User.walletBalance — what the company owes her. On the settlement weekdays an admin pays each expert by hand (bank
 * transfer / STC Pay) and records it («تم السداد»): one Settlement covering every row still owed (red → green), and
 * her balance goes back to 0. Concurrency: the balance is cleared with compare-and-set on the amount the admin saw,
 * so a service completed meanwhile is never marked paid without being in the transfer.
 */
@Injectable()
export class WalletService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Settlements');
  private ticker?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly adminAlerts: AdminAlertsService,
  ) {}

  onModuleInit() {
    // Hourly: on a settlement day, remind the finance admins (once per day) what's owed.
    this.ticker = setInterval(() => {
      this.remindSettlementDay().catch((e: Error) => this.logger.error(`settlement reminder failed: ${e.message}`));
    }, 60 * 60_000);
    this.ticker.unref();
  }

  onModuleDestroy() {
    clearInterval(this.ticker);
  }

  async remindSettlementDay(now = new Date()) {
    const s = await this.settings.get();
    const today = utcToRiyadh(now).date;
    if (nextSettlementDate(s, now) !== today) return;
    const due = await this.prisma.user.aggregate({ where: { role: 'EXPERT', walletBalance: { gt: 0 } }, _count: { _all: true }, _sum: { walletBalance: true } });
    if (!due._count._all) return;
    await this.adminAlerts.raise([
      {
        kind: 'payout_batch',
        title: `اليوم تصفية المستحقات: ${due._count._all} ${due._count._all === 1 ? 'خبيرة' : 'خبيرات'}`,
        body: `إجمالي المستحق ${riyals(due._sum.walletBalance ?? 0)} — حوّلي لكل خبيرة ثم اضغطي «تم السداد»`,
        href: '/payments',
        dedupeKey: `settlement_day:${today}`,
      },
    ]);
  }

  // ───────────── Expert ─────────────

  /** المستحقات: owed now (red rows), paid so far (green rows + each settlement), next settlement day, her payout account. */
  async expertDues(expertId: string) {
    const [user, rows, settlements, paid, profile, s] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id: expertId }, select: { walletBalance: true } }),
      this.prisma.walletTxn.findMany({
        where: { userId: expertId, kind: { notIn: ['WITHDRAWAL', 'WITHDRAWAL_REVERSAL'] } },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: { id: true, kind: true, amountHalalas: true, note: true, createdAt: true, settlementId: true, settlement: { select: { createdAt: true } } },
      }),
      this.prisma.settlement.findMany({
        where: { expertId },
        orderBy: { createdAt: 'desc' },
        take: 30,
        select: { id: true, amountHalalas: true, method: true, accountLabel: true, accountLast4: true, transferRef: true, receiptFileId: true, createdAt: true },
      }),
      this.prisma.settlement.aggregate({ where: { expertId }, _sum: { amountHalalas: true } }),
      this.prisma.expertProfile.findUniqueOrThrow({ where: { userId: expertId }, select: PAYOUT_FIELDS }),
      this.settings.get(),
    ]);
    const account = accountOf(profile);
    return {
      dueHalalas: Math.max(0, user.walletBalance),
      paidHalalas: paid._sum.amountHalalas ?? 0,
      nextSettlementDate: nextSettlementDate(s),
      settlementDays: settlementDaysLabel(s),
      payoutAccount: account
        ? { method: account.method, bankName: profile.payoutBankName, ibanLast4: profile.payoutIbanLast4, phone: profile.payoutPhone }
        : null,
      rows: rows.map(({ settlement, ...r }) => ({ ...r, settled: !!r.settlementId, settledAt: settlement?.createdAt ?? null })),
      settlements,
    };
  }

  // ───────────── Admin (FINANCE / WITHDRAWALS) ─────────────

  /** Who is owed what now (red), with how each one receives it; plus the next settlement day. */
  async dueList() {
    const [experts, s, paidThisMonth] = await Promise.all([
      this.prisma.expertProfile.findMany({
        where: { user: { walletBalance: { gt: 0 } } },
        select: {
          userId: true,
          displayName: true,
          ...PAYOUT_FIELDS,
          user: { select: { phone: true, walletBalance: true } },
        },
        orderBy: { user: { walletBalance: 'desc' } },
        take: 500,
      }),
      this.settings.get(),
      this.prisma.settlement.aggregate({
        where: { createdAt: { gte: new Date(`${utcToRiyadh(new Date()).date.slice(0, 7)}-01T00:00:00+03:00`) } },
        _sum: { amountHalalas: true },
        _count: { _all: true },
      }),
    ]);
    const ids = experts.map((e) => e.userId);
    const [counts, oldest] = await Promise.all([
      this.prisma.walletTxn.groupBy({ by: ['userId'], where: { userId: { in: ids }, settlementId: null, kind: 'BOOKING_EARNING' }, _count: { _all: true } }),
      this.prisma.walletTxn.groupBy({ by: ['userId'], where: { userId: { in: ids }, settlementId: null }, _min: { createdAt: true } }),
    ]);
    return {
      nextSettlementDate: nextSettlementDate(s),
      settlementDays: settlementDaysLabel(s),
      totalDueHalalas: experts.reduce((t, e) => t + e.user.walletBalance, 0),
      paidThisMonth: { count: paidThisMonth._count._all, amountHalalas: paidThisMonth._sum.amountHalalas ?? 0 },
      items: experts.map((e) => {
        const a = accountOf(e);
        return {
          expertId: e.userId,
          name: e.displayName,
          phone: e.user.phone,
          dueHalalas: e.user.walletBalance,
          services: counts.find((c) => c.userId === e.userId)?._count._all ?? 0,
          since: oldest.find((o) => o.userId === e.userId)?._min.createdAt ?? null,
          account: a ? { method: a.method, label: a.label, last4: a.last4 } : null,
        };
      }),
    };
  }

  /** One expert's unpaid rows (what this settlement will cover) and her last settlements. */
  async expertDetail(expertId: string) {
    const p = await this.prisma.expertProfile.findUnique({
      where: { userId: expertId },
      select: { displayName: true, ...PAYOUT_FIELDS, user: { select: { walletBalance: true, phone: true } } },
    });
    if (!p) throw notFound();
    const [rows, settlements] = await Promise.all([
      this.prisma.walletTxn.findMany({
        where: { userId: expertId, settlementId: null },
        orderBy: { createdAt: 'desc' },
        take: 200,
        select: { id: true, kind: true, amountHalalas: true, note: true, refId: true, createdAt: true },
      }),
      this.prisma.settlement.findMany({ where: { expertId }, orderBy: { createdAt: 'desc' }, take: 10 }),
    ]);
    // Booking numbers for the earning rows (refId = booking item id).
    const itemIds = rows.filter((r) => r.kind === 'BOOKING_EARNING' && r.refId).map((r) => r.refId!);
    const items = itemIds.length
      ? await this.prisma.bookingItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, serviceName: true, startsAt: true, booking: { select: { id: true, number: true } } } })
      : [];
    const a = accountOf(p);
    return {
      expertId,
      name: p.displayName,
      phone: p.user.phone,
      dueHalalas: p.user.walletBalance,
      account: a ? { method: a.method, label: a.label, last4: a.last4 } : null,
      rows: rows.map((r) => {
        const i = items.find((x) => x.id === r.refId);
        return { ...r, booking: i ? { id: i.booking.id, number: `HW-${i.booking.number}`, service: i.serviceName, startsAt: i.startsAt } : null };
      }),
      settlements,
    };
  }

  /** Full IBAN / STC Pay number — to copy it into the bank app. Every reveal is audit-logged. */
  async revealAccount(admin: AdminPrincipal, expertId: string, ip: string | null) {
    const p = await this.prisma.expertProfile.findUnique({ where: { userId: expertId }, select: PAYOUT_FIELDS });
    if (!p) throw notFound();
    const a = accountOf(p, true);
    if (!a) throw badRequest('no_payout_account', 'لم تضف الخبيرة طريقة استلام المستحقات بعد');
    await this.audit.log(admin, { action: 'payout_account_revealed', area: 'payments', targetType: 'expert', targetId: expertId, meta: { method: a.method }, ip });
    return { method: a.method, label: a.label, number: a.number };
  }

  /**
   * «تم السداد»: the admin sent `amountHalalas` (what she was shown as due) by hand. Clears her balance with
   * compare-and-set on that amount (a service completed meanwhile → refused, she reloads and sends the difference
   * next time), links every still-owed row to the settlement (red → green), and tells the expert.
   */
  async settle(
    admin: AdminPrincipal,
    body: { expertId: string; amountHalalas: number; transferRef?: string; note?: string; receiptFileId?: string },
    ip: string | null,
  ) {
    const settlement = await this.prisma.$transaction(async (tx) => {
      const p = await tx.expertProfile.findUnique({ where: { userId: body.expertId }, select: PAYOUT_FIELDS });
      if (!p) throw notFound();
      // Locks her user row: completions crediting her wait until this commits.
      const cleared = await tx.user.updateMany({
        where: { id: body.expertId, walletBalance: body.amountHalalas },
        data: { walletBalance: 0 },
      });
      if (cleared.count !== 1) throw conflict('dues_changed', 'تغيّرت مستحقات الخبيرة، حدّثي الصفحة وراجعي المبلغ');
      if (body.receiptFileId) {
        const linked = await tx.storedFile.updateMany({ where: { id: body.receiptFileId, kind: 'RECEIPT', ownerId: null }, data: { ownerId: body.expertId } });
        if (linked.count !== 1) throw badRequest('invalid_receipt', 'ملف الإيصال غير صالح، ارفعيه من جديد');
      }
      const a = accountOf(p);
      const st = await tx.settlement.create({
        data: {
          expertId: body.expertId,
          amountHalalas: body.amountHalalas,
          method: a?.method ?? 'OTHER',
          accountLabel: a?.label ?? 'غير محدد',
          accountLast4: a?.last4 ?? '',
          transferRef: body.transferRef ?? null,
          receiptFileId: body.receiptFileId ?? null,
          note: body.note ?? null,
          adminId: admin.id,
        },
      });
      await tx.walletTxn.updateMany({ where: { userId: body.expertId, settlementId: null }, data: { settlementId: st.id } });
      await this.audit.log(
        admin,
        { action: 'expert_settled', area: 'payments', targetType: 'expert', targetId: body.expertId, meta: { settlementId: st.id, amountHalalas: body.amountHalalas, transferRef: body.transferRef ?? null }, ip },
        tx,
      );
      return st;
    });
    this.notifications.settlementPaid(settlement.id);
    return settlement;
  }

  /** سجل التصفيات (green): every settlement, newest first. */
  async history(page: number, pageSize: number, expertId?: string) {
    const where = expertId ? { expertId } : {};
    const [rows, total] = await Promise.all([
      this.prisma.settlement.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: { expert: { select: { userId: true, displayName: true } } },
      }),
      this.prisma.settlement.count({ where }),
    ]);
    const adminIds = [...new Set(rows.map((r) => r.adminId).filter((x): x is string => !!x))];
    const admins = adminIds.length ? await this.prisma.adminUser.findMany({ where: { id: { in: adminIds } }, select: { id: true, name: true } }) : [];
    return {
      items: rows.map((r) => ({ ...r, by: admins.find((a) => a.id === r.adminId)?.name ?? null })),
      total,
      page,
      pageSize,
    };
  }
}
