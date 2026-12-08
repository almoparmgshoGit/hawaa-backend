import { Injectable } from '@nestjs/common';

import type { AdminPrincipal } from '../common/auth-context.js';
import { AuditService } from '../common/audit.service.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import type { PlatformSettings, Prisma } from '../generated/prisma/client.js';
import type { RefundDestination } from '../generated/prisma/enums.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { AdminAlertsService, riyals } from '../notifications/admin-alerts.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';

type Tx = Prisma.TransactionClient;

export type RefundRequest = {
  /** "item:<itemId>" | "payment:<paymentId>" */
  refKey: string;
  bookingId: string;
  itemId?: string;
  customerId: string;
  amountHalalas: number;
  cancelledBy?: string;
  reason?: string | null;
};

/** Destinations the admin allows, with the default first (used for automatic refunds). */
export function allowedDestinations(s: PlatformSettings): RefundDestination[] {
  const all: RefundDestination[] = [];
  if (s.refundToWalletEnabled) all.push('WALLET');
  if (s.refundToCardEnabled) all.push('ORIGINAL_PAYMENT');
  const def = s.refundDefaultDestination as RefundDestination;
  return all.includes(def) ? [def, ...all.filter((d) => d !== def)] : all;
}

export function needsApproval(s: PlatformSettings, amountHalalas: number) {
  return s.refundApproval === 'ALWAYS' || (s.refundApproval === 'ABOVE' && amountHalalas > s.refundApprovalAboveHalalas);
}

/**
 * استرداد (refunds) — every refund is a Refund row, created inside the cancellation's transaction:
 *  - policy (admin settings): automatic, always approved by staff, or only above an amount;
 *  - destination: the in-app wallet (credited at once) or the original payment method (PROCESSING until the gateway /
 *    staff confirms it with a reference); the admin chooses which are allowed and the default;
 *  - one refund per cause (unique refKey); decisions are compare-and-set on the status; everything is audited.
 */
@Injectable()
export class RefundsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly adminAlerts: AdminAlertsService,
  ) {}

  /** Inside the caller's transaction. Returns the created refund (or the existing one for the same cause). */
  async request(tx: Tx, r: RefundRequest) {
    if (r.amountHalalas <= 0) return null;
    const existing = await tx.refund.findUnique({ where: { refKey: r.refKey } });
    if (existing) return existing;
    const s = await this.settings.get();
    const base = {
      refKey: r.refKey,
      bookingId: r.bookingId,
      itemId: r.itemId,
      customerId: r.customerId,
      requestedHalalas: r.amountHalalas,
      cancelledBy: r.cancelledBy,
      reason: r.reason ?? null,
    };
    const destination = allowedDestinations(s)[0];
    if (needsApproval(s, r.amountHalalas) || !destination) {
      const pending = await tx.refund.create({ data: { ...base, status: 'PENDING_APPROVAL' } });
      await this.adminAlerts.raise(
        [
          {
            kind: 'refund_pending',
            title: `استرداد ${riyals(r.amountHalalas)} بانتظار الموافقة`,
            body: r.reason ? `السبب: ${r.reason}` : 'راجعي الاسترداد ووافقي عليه أو ارفضيه',
            href: '/payments#refunds',
            dedupeKey: `refund_pending:${pending.id}`,
          },
        ],
        tx,
      );
      return pending;
    }
    const refund = await tx.refund.create({ data: { ...base, status: 'PENDING_APPROVAL' } });
    return this.execute(tx, refund.id, destination, r.amountHalalas);
  }

  /** Sends an approved refund on its way: wallet → credited now; original payment → PROCESSING. */
  private async execute(tx: Tx, refundId: string, destination: RefundDestination, amountHalalas: number, admin?: AdminPrincipal) {
    const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId } });
    const now = new Date();
    if (destination === 'WALLET') {
      const done = await tx.refund.updateMany({
        where: { id: refundId, status: 'PENDING_APPROVAL' },
        data: { status: 'COMPLETED', destination, amountHalalas, completedAt: now, completedById: admin?.id ?? null },
      });
      if (done.count !== 1) throw conflict('refund_changed', 'تمت معالجة هذا الاسترداد من قبل');
      if (amountHalalas > 0) {
        // Ledger key = refund id → never credited twice.
        await tx.walletTxn.create({
          data: { userId: refund.customerId, kind: 'REFUND', amountHalalas, refId: refund.id, note: refund.cancelledBy === 'expert' ? 'استرداد — اعتذار الخبيرة' : 'استرداد خدمة ملغاة' },
        });
        await tx.user.update({ where: { id: refund.customerId }, data: { walletBalance: { increment: amountHalalas } } });
      }
    } else {
      const done = await tx.refund.updateMany({
        where: { id: refundId, status: 'PENDING_APPROVAL' },
        data: { status: 'PROCESSING', destination, amountHalalas },
      });
      if (done.count !== 1) throw conflict('refund_changed', 'تمت معالجة هذا الاسترداد من قبل');
    }
    await this.syncAmounts(tx, refund, amountHalalas);
    return tx.refund.findUniqueOrThrow({ where: { id: refundId } });
  }

  /** Item / booking refundHalalas follow the decided amount (requested at cancellation → approved, partial or 0). */
  private async syncAmounts(tx: Tx, refund: { itemId: string | null; bookingId: string; requestedHalalas: number }, amountHalalas: number) {
    const diff = amountHalalas - refund.requestedHalalas;
    if (diff === 0) return;
    if (refund.itemId) await tx.bookingItem.update({ where: { id: refund.itemId }, data: { refundHalalas: amountHalalas } });
    await tx.booking.update({ where: { id: refund.bookingId }, data: { refundHalalas: { increment: diff } } });
  }

  // ───────────── Staff decisions ─────────────

  async approve(admin: AdminPrincipal, id: string, b: { destination: RefundDestination; amountHalalas?: number; note?: string }, ip: string | null) {
    const s = await this.settings.get();
    if (!allowedDestinations(s).includes(b.destination)) throw badRequest('destination_disabled', 'وجهة الاسترداد هذه غير مفعّلة في الإعدادات');
    const refund = await this.prisma.$transaction(async (tx) => {
      const r = await tx.refund.findUnique({ where: { id } });
      if (!r) throw notFound();
      if (r.status !== 'PENDING_APPROVAL') throw conflict('refund_changed', 'تمت معالجة هذا الاسترداد من قبل');
      const amount = b.amountHalalas ?? r.requestedHalalas;
      if (amount <= 0 || amount > r.requestedHalalas) throw badRequest('invalid_amount', 'المبلغ يجب أن يكون بين 0.01 والمبلغ المطلوب');
      await tx.refund.update({ where: { id }, data: { decidedById: admin.id, decidedAt: new Date(), decisionNote: b.note ?? null } });
      const out = await this.execute(tx, id, b.destination, amount, admin);
      await this.audit.log(
        admin,
        { action: 'refund_approved', area: 'payments', targetType: 'refund', targetId: id, meta: { destination: b.destination, amountHalalas: amount, requested: r.requestedHalalas }, ip },
        tx,
      );
      return out;
    });
    this.notifications.refundUpdated(refund.id);
    return refund;
  }

  async reject(admin: AdminPrincipal, id: string, note: string, ip: string | null) {
    const refund = await this.prisma.$transaction(async (tx) => {
      const r = await tx.refund.findUnique({ where: { id } });
      if (!r) throw notFound();
      const done = await tx.refund.updateMany({
        where: { id, status: 'PENDING_APPROVAL' },
        data: { status: 'REJECTED', amountHalalas: 0, decidedById: admin.id, decidedAt: new Date(), decisionNote: note },
      });
      if (done.count !== 1) throw conflict('refund_changed', 'تمت معالجة هذا الاسترداد من قبل');
      await this.syncAmounts(tx, r, 0);
      await this.audit.log(admin, { action: 'refund_rejected', area: 'payments', targetType: 'refund', targetId: id, meta: { note, requested: r.requestedHalalas }, ip }, tx);
      return tx.refund.findUniqueOrThrow({ where: { id } });
    });
    this.notifications.refundUpdated(refund.id);
    return refund;
  }

  /** Original-payment refund done in the gateway / bank: staff confirms with its reference. */
  async complete(admin: AdminPrincipal, id: string, gatewayRef: string, ip: string | null) {
    const refund = await this.prisma.$transaction(async (tx) => {
      const done = await tx.refund.updateMany({
        where: { id, status: 'PROCESSING' },
        data: { status: 'COMPLETED', gatewayRef, completedAt: new Date(), completedById: admin.id },
      });
      if (done.count !== 1) throw conflict('refund_changed', 'هذا الاسترداد ليس قيد التنفيذ');
      await this.audit.log(admin, { action: 'refund_completed', area: 'payments', targetType: 'refund', targetId: id, meta: { gatewayRef }, ip }, tx);
      return tx.refund.findUniqueOrThrow({ where: { id } });
    });
    this.notifications.refundUpdated(refund.id);
    return refund;
  }
}
